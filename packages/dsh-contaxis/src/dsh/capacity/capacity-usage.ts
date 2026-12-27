interface BudgetUsage {
  readonly used: number
  readonly limit: number
}

function formatTokens(count: number): string {
  return count < 1000 ? String(count) : Math.round(count / 1000) + 'k'
}

export function formatConversationBudgetUsage(usage: BudgetUsage, before?: BudgetUsage): string {
  const percent = (used: number) => Math.round((used / usage.limit) * 100) + '%'
  const used = before ? `${formatTokens(before.used)} → ${formatTokens(usage.used)}` : formatTokens(usage.used)
  const share = before ? `${percent(before.used)} → ${percent(usage.used)}` : percent(usage.used)
  return `Conversation budget usage ${used} of ${formatTokens(usage.limit)} (${share}).`
}
