/**
 * Public surface of the permission fence.
 *
 * Exported as one barrel on purpose: capabilities, ranks and the check must come
 * from the same place, so no caller ends up with half the vocabulary and
 * compares ranks by hand.
 *
 * @module @super110/core/permission
 */

export * from './roles.ts'
export * from './fence.ts'
