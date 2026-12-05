export const withdrawalTransitions = {
    pending: ['under_review', 'rejected'],
    under_review: ['approved', 'rejected', 'cancelled'],
    reserved: ['approved', 'rejected'],
    approved: ['processing', 'rejected'],
    processing: ['failed']
};
export function canTransitionWithdrawal(from, to) {
    return withdrawalTransitions[from]?.includes(to) ?? false;
}
export function netPayout(amount, fee) {
    if (!Number.isInteger(amount) || !Number.isInteger(fee) || amount < 0 || fee < 0 || fee > amount)
        throw new Error('Invalid monetary minor units');
    return amount - fee;
}
