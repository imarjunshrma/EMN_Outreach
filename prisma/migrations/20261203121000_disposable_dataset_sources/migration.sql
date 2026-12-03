ALTER TABLE "DisposableEmailDomain"
    DROP CONSTRAINT "DisposableEmailDomain_pkey",
    ADD CONSTRAINT "DisposableEmailDomain_pkey" PRIMARY KEY ("source", "domain");
