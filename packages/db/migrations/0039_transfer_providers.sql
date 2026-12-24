-- Pay System reports Rocket too, and the Balance Chain intake already accepted Upay and bank by type.
-- Only widens what is allowed: older versions of the API keep working with it.
ALTER TABLE incoming_transfers DROP CONSTRAINT IF EXISTS incoming_transfers_provider_check;
ALTER TABLE incoming_transfers ADD CONSTRAINT incoming_transfers_provider_check
  CHECK (provider IN ('bkash', 'nagad', 'rocket', 'upay', 'bank'));
