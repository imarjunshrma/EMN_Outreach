import { Button } from '@/components/ui';

/** "Download sample sheet" in Excel and CSV. `href` is the template URL without a format; cookies carry the session. */
export function SampleSheetButtons({ href }: { href: string }) {
  const join = href.includes('?') ? '&' : '?';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <a href={`${href}${join}format=xlsx`} download><Button variant="secondary">Download sample sheet (Excel)</Button></a>
      <a href={`${href}${join}format=csv`} download className="text-sm font-medium text-blue-700 underline">or CSV</a>
    </div>
  );
}
