// Destructive reset tools cannot distinguish test data from protected evidence.
// Keep them fail-closed until a separately approved retention-safe workflow exists.
function protectFinancialHistory(req, res) {
  return res.status(409).json({
    code: 'FINANCIAL_HISTORY_PROTECTED',
    error: 'Financial-history deletion is blocked. Account deletion must preserve purchase, payment and audit records.',
  });
}
module.exports = { protectFinancialHistory };
