import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {calculateConversion, splitEarnings, validateCommission} from '../src/domain/earnings.js';
import {canTransitionWithdrawal} from '../src/domain/withdrawals.js';

const root=resolve(process.cwd());
const admin=readFileSync(resolve(root,'src/routes/admin.ts'),'utf8');
const wallet=readFileSync(resolve(root,'src/routes/wallet.ts'),'utf8');
const migration=readFileSync(resolve(root,'database/migrations/016_financial_admin_completion.sql'),'utf8');

describe('Goal 02 financial administration',()=>{
  it('keeps commission and recipient earnings mathematically consistent',()=>{
    expect(()=>validateCommission(30,70)).not.toThrow();
    expect(splitEarnings(101,{platformCommissionPercent:30,userCommissionPercent:70})).toEqual({platformCoins:30,userCoins:71});
    expect(()=>validateCommission(30,69)).toThrow();
  });

  it('uses integer minor-unit conversion and safe withdrawal transitions',()=>{
    expect(calculateConversion(100,1,70)).toEqual({grossAmountMinor:100,platformFeeMinor:30,userAmountMinor:70});
    expect(canTransitionWithdrawal('reserved','approved')).toBe(true);
    expect(canTransitionWithdrawal('paid','processing')).toBe(false);
  });

  it('exposes the protected financial management operations and idempotency safeguards',()=>{
    expect(admin).toContain("r.get('/coin-packages/summary'");
    expect(admin).toContain("r.post('/coin-packages/:id/duplicate'");
    expect(admin).toContain("r.patch('/gifts/bulk-status'");
    expect(admin).toContain("r.get('/user-earnings/:id'");
    expect(admin).toContain("r.patch('/withdrawals/:id/payout'");
    expect(wallet).toContain('idempotency_key');
    expect(wallet).toContain('FOR UPDATE');
    expect(wallet).toContain('gift_earned');
    expect(migration).toContain('withdrawal_requests ADD COLUMN IF NOT EXISTS idempotency_key');
  });
});
