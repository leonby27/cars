-- One row also serializes publishing with short importer write transactions.
CREATE TABLE catalog_exchange_rates (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  rates jsonb NOT NULL CHECK (jsonb_typeof(rates) = 'object'),
  published_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO catalog_exchange_rates (rates)
VALUES ('{"usdByn":3.0228,"cnyBynPer10":4.5319,"eurByn":3.2848,"krwBynPer1000":2.2698,"rubBynPer100":3.6688,"rateDate":"12.12.2026"}');
