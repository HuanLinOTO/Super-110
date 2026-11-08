/**
 * The Super session's prompt sections, in a fixed order.
 *
 * The persona text is carried over verbatim from the bot's existing production
 * configuration (十一灵, 傲娇小恶魔系猫娘). Personality and authority are
 * orthogonal: she is a bratty catgirl *and* the layer that dispatches work, and
 * neither role restricts the other.
 *
 * Two departures from that configuration are deliberate:
 *
 * 1. Its 【工具使用规则】 block is dropped. It names `send_message`,
 *    `send_image` and `generate_mermaid` — tools this project does not mount —
 *    and it describes the merged-forward "process card" that was cut. Left in
 *    place it would instruct the model to call tools that do not exist. The
 *    existing bot overrides that block in code for the same reason.
 * 2. Its own emphasis marks are stripped. The persona forbids Markdown in
 *    replies while using `**…**` to emphasise its own rules; a model that reads
 *    bold in its own instructions tends to echo it back.
 *
 * Section order is fixed (persona → send rules → identity rules) so the KV
 * prefix stays reusable across turns.
 *
 * @module @super110/core/prompt/persona
 */
import type { ThreadRef } from '../domain/model.ts';
/** Section name for the persona body. Scope-only: register it on the agent. */
export declare const PERSONA_SECTION = "deployment:persona-prefix";
/** The character. */
export declare const PERSONA: string;
/**
 * How a reply actually leaves the building.
 *
 * There is exactly one outbound tool. The "process card" the old bot sent — a
 * merged-forward node built from a list of step strings — is gone: it cost a
 * message per step and read as machine narration. Long content goes out as one
 * rendered picture instead.
 */
export declare const SEND_RULES: string;
/**
 * Who is who.
 *
 * Display names are free to change by anyone in the group, so identity is the
 * numeric id in the parentheses and nothing else. Without this rule, renaming
 * yourself to the owner's nickname is a working impersonation.
 */
export declare const IDENTITY_RULE: string;
/**
 * Who the bot's owner actually is, resolved from configuration rather than
 * baked into the persona text.
 *
 * The uid is the only durable half of the relationship — a display name is
 * whatever someone typed into their profile today — so it must come from config
 * where it can be corrected without editing prose.
 *
 * @param owners - owner uids from configuration.
 * @returns one prompt section, or an empty string when no owner is configured.
 */
export declare function renderOwnerRule(owners: readonly string[]): string;
/**
 * Render one inbound message the way the model reads it: the conversation's
 * context as attributes, then the words.
 *
 * @param input - the pieces a source normalized.
 * @returns one self-describing line, safe to put in a prompt.
 */
export declare function renderInbound(input: {
    thread: ThreadRef;
    sender: {
        id: string;
        name: string;
    };
    text: string;
    addressed: boolean;
    at: number;
}): string;
//# sourceMappingURL=persona.d.ts.map