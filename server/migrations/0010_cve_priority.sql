-- Migration 0010: Ubuntu's own CVE rating (D-023)

-- Ubuntu priority (negligible/low/medium/high/critical) for CVEs without a CVSS score.
ALTER TABLE cve_info ADD COLUMN priority TEXT;
-- CVEs that no source has rated yet.
ALTER TABLE cve_scans ADD COLUMN unrated_count INTEGER NOT NULL DEFAULT 0;

-- Look up everything again that came back without a score.
UPDATE cve_info SET checked_at = NULL WHERE score IS NULL;
