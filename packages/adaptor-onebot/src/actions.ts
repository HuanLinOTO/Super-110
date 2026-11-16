/**
 * Every action a NapCat OneBot answers, as one sorted list.
 *
 * @remarks
 * A snapshot, and only ever a hint: NapCat's own enum is the authority, and
 * this file is a copy of it taken from `napcat-types@0.0.17`
 * (`napcat-onebot/action/router.ts`, the `ActionName` table; the `test_*`
 * rows and the `unknown` placeholder are dropped). It exists for two things and
 * neither of them refuses a call:
 *
 * - a typo gets a suggestion instead of a bare retcode, and
 * - the tests can hold the skill documents to the names that actually exist.
 *
 * So a missing row costs a hint and nothing else. A wrong row would cost more,
 * which is why this list is never treated as "what the platform can do".
 *
 * @module @super110/adaptor-onebot/actions
 */

/** One action name, as the implementation spells it over the wire. */
export const ONEBOT_ACTIONS: readonly string[] = [
  '_del_group_notice',
  '_get_group_notice',
  '_get_model_show',
  '_mark_all_as_read',
  '_send_group_notice',
  '_set_model_show',
  'bot_exit',
  'can_send_image',
  'can_send_record',
  'cancel_online_file',
  'check_url_safely',
  'clean_cache',
  'clean_stream_temp_file',
  'click_inline_keyboard_button',
  'create_collection',
  'create_flash_task',
  'create_group_file_folder',
  'del_group_album_media',
  'delete_essence_msg',
  'delete_friend',
  'delete_group_file',
  'delete_group_folder',
  'delete_msg',
  'do_group_album_comment',
  'download_file',
  'download_file_image_stream',
  'download_file_record_stream',
  'download_file_stream',
  'download_fileset',
  'fetch_custom_face',
  'fetch_emoji_like',
  'forward_friend_single_msg',
  'forward_group_single_msg',
  'friend_poke',
  'get_ai_characters',
  'get_ai_record',
  'get_clientkey',
  'get_collection_list',
  'get_cookies',
  'get_credentials',
  'get_csrf_token',
  'get_doubt_friends_add_request',
  'get_emoji_likes',
  'get_essence_msg_list',
  'get_file',
  'get_fileset_id',
  'get_fileset_info',
  'get_flash_file_list',
  'get_flash_file_url',
  'get_forward_msg',
  'get_friend_list',
  'get_friend_msg_history',
  'get_friends_with_category',
  'get_group_album_media_list',
  'get_group_at_all_remain',
  'get_group_detail_info',
  'get_group_file_system_info',
  'get_group_file_url',
  'get_group_files_by_folder',
  'get_group_honor_info',
  'get_group_ignore_add_request',
  'get_group_ignored_notifies',
  'get_group_info',
  'get_group_info_ex',
  'get_group_list',
  'get_group_member_info',
  'get_group_member_list',
  'get_group_msg_history',
  'get_group_root_files',
  'get_group_shut_list',
  'get_group_system_msg',
  'get_guild_list',
  'get_guild_service_profile',
  'get_image',
  'get_login_info',
  'get_mini_app_ark',
  'get_msg',
  'get_online_clients',
  'get_online_file_msg',
  'get_private_file_url',
  'get_profile_like',
  'get_qun_album_list',
  'get_recent_contact',
  'get_record',
  'get_rkey',
  'get_rkey_server',
  'get_robot_uin_range',
  'get_share_link',
  'get_status',
  'get_stranger_info',
  'get_unidirectional_friend_list',
  'get_version_info',
  'group_poke',
  'mark_group_msg_as_read',
  'mark_msg_as_read',
  'mark_private_msg_as_read',
  'move_group_file',
  'nc_get_packet_status',
  'nc_get_rkey',
  'nc_get_user_status',
  'ocr_image',
  'receive_online_file',
  'refuse_online_file',
  'rename_group_file',
  'send_ark_share',
  'send_flash_msg',
  'send_forward_msg',
  'send_group_ai_record',
  'send_group_ark_share',
  'send_group_forward_msg',
  'send_group_msg',
  'send_group_sign',
  'send_like',
  'send_msg',
  'send_online_file',
  'send_online_folder',
  'send_packet',
  'send_poke',
  'send_private_forward_msg',
  'send_private_msg',
  'set_diy_online_status',
  'set_doubt_friends_add_request',
  'set_essence_msg',
  'set_friend_add_request',
  'set_friend_remark',
  'set_group_add_option',
  'set_group_add_request',
  'set_group_admin',
  'set_group_album_media_like',
  'set_group_ban',
  'set_group_card',
  'set_group_kick',
  'set_group_kick_members',
  'set_group_leave',
  'set_group_name',
  'set_group_portrait',
  'set_group_remark',
  'set_group_robot_add_option',
  'set_group_search',
  'set_group_sign',
  'set_group_special_title',
  'set_group_todo',
  'set_group_whole_ban',
  'set_input_status',
  'set_msg_emoji_like',
  'set_online_status',
  'set_qq_avatar',
  'set_qq_profile',
  'set_restart',
  'set_self_longnick',
  'trans_group_file',
  'translate_en2zh',
  'upload_file_stream',
  'upload_group_file',
  'upload_image_to_qun_album',
  'upload_private_file',
]

/** Everything the four `send_*`-family prefixes cover: what the flood control is about. */
const THROTTLING = /^(?:send_|upload_|forward_)/

/**
 * Whether one action puts a message in front of people.
 *
 * @param action - OneBot action name.
 * @returns whether it should wait behind the other outbound traffic.
 */
export function sendsOutbound(action: string): boolean {
  return THROTTLING.test(action)
}

/**
 * The known actions closest to a name that is not in the list.
 *
 * @param action - the name the model used.
 * @returns up to two candidates; empty when nothing is close enough to be worth
 *   suggesting, because a wrong suggestion is worse than none.
 */
export function suggestActions(action: string): string[] {
  const needle = action.trim().toLowerCase()
  if (needle === '') return []
  const scored: { name: string; distance: number }[] = []
  for (const name of ONEBOT_ACTIONS) {
    if (name.includes(needle) || needle.includes(name)) {
      scored.push({ distance: Math.abs(name.length - needle.length), name })
      continue
    }
    const distance = editDistance(name, needle, 3)
    if (distance <= 2) scored.push({ distance, name })
  }
  scored.sort((left, right) => left.distance - right.distance || left.name.localeCompare(right.name))
  return scored.slice(0, 2).map((entry) => entry.name)
}

/**
 * Levenshtein distance, abandoned once it cannot come in under `limit`.
 *
 * @param left - first string.
 * @param right - second string.
 * @param limit - distance above which the exact value is not needed.
 * @returns the distance, or `limit + 1` when it exceeds `limit`.
 */
function editDistance(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1
  let previous = Array.from({ length: right.length + 1 }, (_unused, index) => index)
  for (let i = 1; i <= left.length; i++) {
    const current = [i]
    for (let j = 1; j <= right.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1)
      const insertion = (current[j - 1] ?? 0) + 1
      const deletion = (previous[j] ?? 0) + 1
      current.push(Math.min(substitution, insertion, deletion))
    }
    const best = Math.min(...current)
    if (best > limit) return limit + 1
    previous = current
  }
  return previous[right.length] ?? limit + 1
}
