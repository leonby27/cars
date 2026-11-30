ALTER TABLE partner_requests
  DROP CONSTRAINT partner_requests_status_check,
  ADD CONSTRAINT partner_requests_status_check
    CHECK (status IN ('new', 'contact_unavailable', 'in_progress', 'waiting', 'declined', 'paid', 'completed'));
