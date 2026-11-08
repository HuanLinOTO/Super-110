/**
 * The source contract — the only way a platform reaches Super-110.
 *
 * A source does two things and knows nothing else: it turns its platform's
 * events into {@link Trigger}s, and it puts an outbound message into one of its
 * own threads. It never decides whether to answer, never talks to an agent, and
 * never learns what a ticket is. Everything else lives above this line, which is
 * what lets a second platform arrive as one more package instead of a rewrite.
 *
 * @module @super110/core/source/contract
 */
export {};
//# sourceMappingURL=contract.js.map