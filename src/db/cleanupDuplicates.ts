/**
 * Automatic background deletion/deduplication is intentionally disabled.
 * Records (customers, contracts/sales, payments, reps, employees, funds,
 * customer lists, and inventory items) must ONLY be deleted when the user
 * explicitly triggers a delete action from the UI delete buttons.
 */
export async function cleanupDuplicateEntities() {
  return;
}
