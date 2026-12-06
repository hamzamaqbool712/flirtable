export type EarningsSplit = {
  platformCommissionPercent: number;
  userCommissionPercent: number;
};

export function validateEarningsSplit(split: EarningsSplit): void {
  const values = [split.platformCommissionPercent, split.userCommissionPercent];
  if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 100)) {
    throw new Error('Commission percentages must be between 0 and 100');
  }
  if (Math.round((split.platformCommissionPercent + split.userCommissionPercent) * 100) !== 10000) {
    throw new Error('Commission percentages must total 100%');
  }
}

export function validateCommission(platformPercent: number, userPercent: number): void {
  validateEarningsSplit({platformCommissionPercent: platformPercent, userCommissionPercent: userPercent});
}

export function eligibleForWithdrawal(input: {accountType: string; status: string; emailVerified: boolean; availableCashMinor: number; minimumMinor: number}): boolean {
  return input.accountType !== 'guest' && input.status === 'active' && input.emailVerified && Number.isInteger(input.availableCashMinor) && input.availableCashMinor >= input.minimumMinor;
}

export function calculateConversion(earnedCoins: number, coinRateMinor: number, userPercent: number): {grossAmountMinor: number; platformFeeMinor: number; userAmountMinor: number} {
  if (!Number.isInteger(earnedCoins) || earnedCoins <= 0 || !Number.isInteger(coinRateMinor) || coinRateMinor <= 0) throw new Error('Invalid conversion inputs');
  if (!Number.isFinite(userPercent) || userPercent < 0 || userPercent > 100) throw new Error('Invalid user earnings percentage');
  const grossAmountMinor = earnedCoins * coinRateMinor;
  const platformFeeMinor = Math.floor(grossAmountMinor * (100 - userPercent) / 100);
  return {grossAmountMinor, platformFeeMinor, userAmountMinor: grossAmountMinor - platformFeeMinor};
}

export function splitEarnings(earnedCoins: number, split: EarningsSplit): { platformCoins: number; userCoins: number } {
  if (!Number.isInteger(earnedCoins) || earnedCoins < 0) throw new Error('Earned coins must be a non-negative integer');
  validateEarningsSplit(split);
  const platformCoins = Math.floor(earnedCoins * split.platformCommissionPercent / 100);
  return { platformCoins, userCoins: earnedCoins - platformCoins };
}
