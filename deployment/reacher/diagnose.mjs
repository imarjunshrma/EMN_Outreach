import { execFile, spawn } from 'node:child_process';
import { resolve4, resolve6, resolveMx, resolveTxt, reverse } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { createClient } from './client.mjs';

const exec = promisify(execFile);
const container = process.env.REACHER_CONTAINER ?? 'reacher-local';
const docker = process.env.DOCKER_BIN ?? 'docker';
const run = async (...args) => (await exec(docker, args, { timeout: 10000 })).stdout.trim();
const check = async (fn) => {
  try { return { status: 'PASS', evidence: await fn() }; }
  catch (error) { return { status: 'FAIL', error: error?.code ?? error?.message ?? 'CHECK_FAILED' }; }
};
const unset = { status: 'NOT_CONFIGURED' };
const domain = (process.env.RCH__FROM_EMAIL ?? '').split('@').at(-1);
const hostname = process.env.RCH__HELLO_NAME;
const addresses = async name => (await Promise.allSettled([resolve4(name), resolve6(name)])).flatMap(row => row.status === 'fulfilled' ? row.value : []);

async function smtp(mx, hello) {
  const child = spawn(docker, ['exec', '-i', container, 'nc', '-w', '6', mx, '25'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const plain = Duplex.from({ readable: child.stdout, writable: child.stdin });
  let stream = plain;
  const stages = {};
  let stage = 'greeting';
  const deadline = setTimeout(() => { stream.destroy(); child.kill(); }, 18000);
  const reply = () => new Promise((resolve, reject) => {
    let data = '';
    const cleanup = () => { stream.off('data', onData); stream.off('close', onClose); stream.off('error', onError); };
    const onClose = () => { cleanup(); reject(new Error('SMTP connection closed or timed out')); };
    const onError = error => { cleanup(); reject(error); };
    const onData = chunk => {
      data += chunk.toString();
      if (data.length > 8192) { cleanup(); reject(new Error('SMTP reply exceeded limit')); return; }
      const lines = data.trimEnd().split(/\r?\n/);
      if (data.endsWith('\n') && /^\d{3} /.test(lines.at(-1))) {
        cleanup(); stream.pause(); resolve({ code: Number(lines.at(-1).slice(0, 3)), lines });
      }
    };
    stream.on('data', onData); stream.once('close', onClose); stream.once('error', onError); stream.resume();
  });
  async function expectReply(expected, command) {
    const next = reply();
    if (command) stream.write(`${command}\r\n`);
    const response = await next;
    if (response.code !== expected) throw new Error(`SMTP response ${response.code}`);
    return response;
  }
  plain.on('error', () => {});
  child.on('error', () => plain.destroy());
  try {
    await expectReply(220);
    stages.greeting = 'PASS';
    stage = 'ehlo';
    const ehlo = await expectReply(250, `EHLO ${hello}`);
    stages.ehlo = 'PASS';
    stage = 'starttls';
    if (!ehlo.lines.some(line => /^250[- ]STARTTLS(?:\s|$)/i.test(line))) {
      stages.starttls = 'NOT_ADVERTISED';
      return { status: 'WARNING', stages };
    }
    await expectReply(220, 'STARTTLS');
    stream = connect({ socket: plain, servername: mx, rejectUnauthorized: true });
    stream.on('error', () => {});
    plain.resume();
    await new Promise((resolve, reject) => {
      stream.once('secureConnect', resolve);
      stream.once('error', reject);
      stream.once('close', () => reject(new Error('TLS connection closed')));
    });
    stages.starttls = 'PASS';
    stage = 'ehloAfterTls';
    await expectReply(250, `EHLO ${hello}`);
    stages.ehloAfterTls = 'PASS';
    return { status: 'PASS', stages };
  } catch (error) {
    return { status: 'FAIL', stages, stage, error: error.code ?? error.message };
  } finally {
    clearTimeout(deadline);
    if (!stream.destroyed) stream.end('QUIT\r\n');
    child.kill();
  }
}

const report = { checkedAt: new Date().toISOString(), container: await check(async () => {
  const state = await run('inspect', '--format', '{{.State.Status}}', container);
  if (state !== 'running') throw new Error(state);
  return state;
}), effectiveIdentity: await check(async () => {
  const output = await run('exec', container, 'sh', '-c',
    'printf "%s\n%s\n" "${RCH__FROM_EMAIL:-hello@localhost}" "${RCH__HELLO_NAME:-localhost}"');
  const [sender, ehlo] = output.split('\n');
  return { sender, ehlo, source: 'container environment or image defaults' };
}), api: await check(async () => process.env.REACHER_HEALTH_IN_CONTAINER === '1'
  ? JSON.parse(await run('exec', container, 'wget', '-qO-', '-T', '5', 'http://127.0.0.1:8080/version'))
  : createClient({ url: process.env.REACHER_URL, timeoutMs: 5000 }).health()) };
if (report.effectiveIdentity.evidence?.ehlo === 'localhost' || report.effectiveIdentity.evidence?.sender?.endsWith('@localhost')) report.effectiveIdentity.status = 'WARNING';
report.httpsEgressIp = await check(async () => {
  const ip = await run('exec', container, 'wget', '-qO-', '-T', '7', 'https://api.ipify.org');
  if (isIP(ip) !== 4) throw new Error('No public IPv4 observed');
  return ip;
});
const ip = report.httpsEgressIp.evidence;
report.ptr = ip ? await check(() => reverse(ip)) : unset;
report.forward = report.ptr.evidence ? await check(async () => {
  const records = await Promise.all(report.ptr.evidence.map(async name => ({ name, addresses: await addresses(name) })));
  return { records, matchesHttpsEgress: records.some(record => record.addresses.includes(ip)) };
}) : unset;
if (report.forward.evidence && !report.forward.evidence.matchesHttpsEgress) report.forward.status = 'WARNING';
const validHost = name => /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i.test(name ?? '');
report.helloName = validHost(hostname) ? await check(async () => {
  const ips = await addresses(hostname);
  if (!ips.length) throw new Error('Hostname has no A/AAAA records');
  return { hostname, ips, matchesHttpsEgress: ips.includes(ip) };
}) : unset;
if (report.helloName.evidence && !report.helloName.evidence.matchesHttpsEgress) report.helloName.status = 'WARNING';
report.sender = validHost(domain) && process.env.RCH__FROM_EMAIL.includes('@') ? await check(async () => {
  const [mx, ips, spf, dmarc] = await Promise.all([
    resolveMx(domain), addresses(domain),
    resolveTxt(domain).then(rows => rows.map(row => row.join('')).filter(row => /^v=spf1\b/i.test(row))).catch(() => null),
    resolveTxt(`_dmarc.${domain}`).then(rows => rows.map(row => row.join('')).filter(row => /^v=DMARC1\b/i.test(row))).catch(() => null),
  ]);
  return { domain, mx, ips, spf, dmarc };
}) : unset;
if (report.sender.evidence && (report.sender.evidence.spf?.length !== 1 || report.sender.evidence.dmarc?.length !== 1)) report.sender.status = 'WARNING';
const mx = report.sender.evidence?.mx.sort((a, b) => a.priority - b.priority)[0]?.exchange.replace(/\.$/, '');
report.tcp25 = validHost(mx) ? await check(() => run('exec', container, 'nc', '-z', '-w', '6', mx, '25').then(() => mx)) : unset;
report.smtp = report.tcp25.status === 'PASS' && (validHost(hostname) || ip) ? await smtp(mx, validHost(hostname) ? hostname : `[${ip}]`) : unset;
console.log(JSON.stringify(report, null, 2));
