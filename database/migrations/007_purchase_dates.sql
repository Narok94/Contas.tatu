BEGIN;
ALTER TABLE finance_v2.card_expenses ADD COLUMN IF NOT EXISTS purchase_date date;

-- Match the owner's confirmed import signatures, including the exact importer timestamp.
-- Restrict to the original household and card. Ambiguous or edited records need manual review.
WITH candidates AS (
  SELECT e.id, e.household_id, (e.created_at AT TIME ZONE 'UTC')::date AS day,
    count(*) OVER (PARTITION BY e.description,e.amount,e.created_at) AS matches
  FROM finance_v2.card_expenses e JOIN finance_v2.credit_cards c
    ON (c.household_id,c.id)=(e.household_id,e.card_id)
  WHERE e.household_id='ad72e2a0-2643-4c2b-9c31-e15d77103101'
    AND c.name='Cartão' AND e.month=DATE '2026-10-01'
    AND (e.created_at AT TIME ZONE 'UTC')::time=TIME '15:00'
    AND encode(sha256(convert_to(e.description || '|' || (e.amount*100)::bigint || '|' ||
      to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD'),'UTF8')), 'hex') IN (
      'a45f29adeb6de938ff5c2e9a21e5fb367947b3fa533e37493ef5e10f8bb887bf',
      'a90f402d3bb5a18cb8fc85a85a23096c2c4c443eed164ebb193601288f446b83',
      '97e1716eb57b577f6e1934c7fa1cffeb15f708e0aaa830364a7b6feb00890ec8',
      'c2ec912653078a125e3f9e2ce31ba85d60e5af0f9a7333fbdf330f26da85c8b0',
      '69117d9052b49fe24a521e30bd5aa478a73817115945ee285409600b9a767e29',
      '919716443b13721b19feea2ef64a8f03792338fc785d14d84af012b738ab05df',
      'e99baf7135e8b75ebd86b4e7664f0ab2b142f520e24220dd45de252905acc5c6',
      'ac0c85c9b85ad22418cebfa72ae243d320acb9f7a2674f109273897a0d8faf39',
      '76e0026cf8fb98b4739fa08ac8aec897d39385b5f02987140868726b8a329230',
      'cc309bb83021a3ef35a13048516e931bec63a2c5febca50718df4d7ad50e4b92',
      '765a68fb2dc3b19f222a15f7ee1d22662eaea56f5abed639dd5382db58913710',
      '6f27a23c9abe4d4d78d5baf0827f899f5e5fc20396378fafcb88d5048f0f5565',
      '6afa7774341f58c07cfe1bedfb866a194d2795d81d36651b33357acbe5cbca7b'
    )
), changed AS (
UPDATE finance_v2.card_expenses e SET purchase_date=c.day FROM candidates c
 WHERE (e.household_id,e.id)=(c.household_id,c.id) AND c.matches=1 AND e.purchase_date IS NULL RETURNING e.household_id
)
UPDATE finance_v2.households SET revision=revision+1 WHERE id IN (SELECT household_id FROM changed);
COMMIT;
