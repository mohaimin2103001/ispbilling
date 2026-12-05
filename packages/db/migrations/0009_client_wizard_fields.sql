/* Additional optional profile fields for 3-Step Client Add Wizard */

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS alt_phone text,
  ADD COLUMN IF NOT EXISTS sub_area text,
  ADD COLUMN IF NOT EXISTS nid_enc bytea,
  ADD COLUMN IF NOT EXISTS nid_last4 text,
  ADD COLUMN IF NOT EXISTS photo_data_url text,
  ADD COLUMN IF NOT EXISTS nid_doc_enc bytea,
  ADD COLUMN IF NOT EXISTS onu_vendor text,
  ADD COLUMN IF NOT EXISTS onu_mac text,
  ADD COLUMN IF NOT EXISTS fiber_meters_used int,
  ADD COLUMN IF NOT EXISTS notes text;
