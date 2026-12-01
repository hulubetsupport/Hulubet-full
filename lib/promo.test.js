'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockPool } = require('../mock-db');

test('Promo mock-db supports upsert, toggle, case-insensitive lookup, and COALESCE user credit', async () => {
  const pool = createMockPool();

  // Seed a user with NULL/0 bonus_balance
  await pool.query(
    `INSERT INTO users (user_id,telegram_username,full_name) VALUES ($1,$2,$3)`,
    ['u100', 'tester', 'Tester']
  );

  // Admin upsert promo code (create then update existing without 23505 crash)
  await pool.query(
    `INSERT INTO promo_codes (code,bonus_amount,max_uses,times_used,is_active)
     VALUES ($1,$2,$3,0,TRUE)
     ON CONFLICT (code) DO UPDATE SET bonus_amount=EXCLUDED.bonus_amount,max_uses=EXCLUDED.max_uses,is_active=TRUE`,
    ['WELCOME25', 25, 10]
  );
  await pool.query(
    `INSERT INTO promo_codes (code,bonus_amount,max_uses,times_used,is_active)
     VALUES ($1,$2,$3,0,TRUE)
     ON CONFLICT (code) DO UPDATE SET bonus_amount=EXCLUDED.bonus_amount,max_uses=EXCLUDED.max_uses,is_active=TRUE`,
    ['WELCOME25', 30, 5]
  );

  const lookup = await pool.query(`SELECT * FROM promo_codes WHERE UPPER(TRIM(code))=$1 FOR UPDATE`, ['WELCOME25']);
  assert.equal(lookup.rows.length, 1);
  assert.equal(lookup.rows[0].bonus_amount, 30);
  assert.equal(lookup.rows[0].max_uses, 5);
  assert.equal(lookup.rows[0].is_active, true);

  // Redeem using COALESCE update
  await pool.query(
    'UPDATE users SET balance=$1,bonus_balance=COALESCE(bonus_balance,0)+$2,wager_requirement_left=COALESCE(wager_requirement_left,0)+$3 WHERE user_id=$4',
    [30, 30, 1500, 'u100']
  );
  await pool.query('INSERT INTO promo_redemptions (user_id,code,amount_awarded) VALUES ($1,$2,$3)', ['u100', 'WELCOME25', 30]);
  await pool.query('UPDATE promo_codes SET times_used=COALESCE(times_used,0)+1 WHERE code=$1', ['WELCOME25']);

  const uAfter = (await pool.query('SELECT * FROM users WHERE user_id=$1', ['u100'])).rows[0];
  assert.equal(uAfter.balance, 30);
  assert.equal(uAfter.bonus_balance, 30);
  assert.equal(uAfter.wager_requirement_left, 1500);

  const dupCheck = await pool.query('SELECT 1 FROM promo_redemptions WHERE user_id=$1 AND UPPER(TRIM(code))=$2', ['u100', 'welcome25']);
  assert.equal(dupCheck.rows.length, 1);

  // Toggle off & back on
  const off = await pool.query(`UPDATE promo_codes SET is_active=NOT COALESCE(is_active,FALSE) WHERE UPPER(TRIM(code))=$1 RETURNING code,is_active`, ['WELCOME25']);
  assert.equal(off.rows[0].is_active, false);
  const on = await pool.query(`UPDATE promo_codes SET is_active=NOT COALESCE(is_active,FALSE) WHERE UPPER(TRIM(code))=$1 RETURNING code,is_active`, ['WELCOME25']);
  assert.equal(on.rows[0].is_active, true);
});
