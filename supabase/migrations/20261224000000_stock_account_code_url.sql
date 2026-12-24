-- Optional HTTP(S) link stored per account to fetch its login/2FA code.
ALTER TABLE ruang_kerja.stock_accounts ADD COLUMN IF NOT EXISTS code_url text;
