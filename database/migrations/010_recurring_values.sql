-- An empty schedule keeps the original variable-month behavior.
ALTER TABLE finance_v2.recurring_definitions
  ADD COLUMN IF NOT EXISTS recurring_values jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(recurring_values) = 'object');
