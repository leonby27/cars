ALTER TABLE partner_requests ADD COLUMN status_changed_at timestamptz;

UPDATE partner_requests
SET status_changed_at = CASE
  WHEN status = 'new' THEN assigned_at
  WHEN status = 'completed' THEN coalesce(completed_at, updated_at)
  ELSE updated_at
END;

ALTER TABLE partner_requests
  ALTER COLUMN status_changed_at SET DEFAULT now(),
  ALTER COLUMN status_changed_at SET NOT NULL;
