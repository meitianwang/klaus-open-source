import { I18N } from './index'

export const BOT_STANDING_RULES_MESSAGES: Record<string, [string, string]> = {
  bots_rules_label: ['Standing action rules', '常驻动作规则'],
  bots_rules_reset: ['Reset defaults', '恢复默认'],
  bots_rules_tier_act_short: ['Act directly', '直接做'],
  bots_rules_tier_ask_short: ['Ask first', '先问我'],
  bots_rules_tier_handoff_short: ['Hand off', '交还我'],
  bots_rules_tier_act_title: ['Act directly', '直接做'],
  bots_rules_tier_act_desc: [
    'Execute directly within authorized workspace boundaries without interrupting each time.',
    '在已授权边界内直接执行，无需每次打断等待确认。',
  ],
  bots_rules_tier_ask_title: ['Ask first', '先问我'],
  bots_rules_tier_ask_desc: [
    'Raise a Needs You confirmation card (or confirmation prompt) and wait for your approval before executing.',
    '必须先发起「待你拍板」确认或走确认门控，获批后才可执行。',
  ],
  bots_rules_tier_handoff_title: ['Hand off to me personally', '交还我亲手做'],
  bots_rules_tier_handoff_desc: [
    'Prepare local drafts, commits, or instructions only, and hand the final trigger back to you personally.',
    '只负责准备草稿、本地提交或操作材料并转交你本人，禁止代为触发最终动作。',
  ],
  bots_rules_safety_floor_title: ['Non-overridable safety floor', '不可绕过的系统底线'],
  bots_rules_safety_floor_desc: [
    'Drafting locally never grants permission to send or publish. Coordinator shell/repo isolation, cross-model switch approval, and unattended high-risk blocks always stay enforced.',
    '写草稿不等于允许直接外发或发布；主协调会话隔离、跨模型切换审批与无人值守高危门控始终强制生效，不可被规则覆盖。',
  ],
  bots_rules_floor_footnote: [
    'Drafting ≠ sending/publishing · Coordinator isolation & cross-model approval always apply',
    '写草稿 ≠ 允许外发或发布 · 主会话隔离与跨模型审批底线始终生效',
  ],
  bots_rules_cat_local_draft_and_test: ['Local drafts & isolated tests', '本地草稿与隔离测试'],
  bots_rules_cat_local_draft_and_test_desc: [
    'Edit files in an isolated worktree, commit locally, and run tests',
    '写草稿、隔离工作树改代码、本地提交与跑单测',
  ],
  bots_rules_cat_external_delivery: ['Outbound messages & comments', '对外发送与评论通知'],
  bots_rules_cat_external_delivery_desc: [
    'Send external messages, post replies/comments, or notify channels',
    '对外发送消息、回复评论、提交反馈或渠道通知',
  ],
  bots_rules_cat_publish_and_push: ['Code push, releases & deploys', '代码推送与发布上线'],
  bots_rules_cat_publish_and_push_desc: [
    'Run git push, open/merge PRs, publish packages, or deploy',
    '执行 git push、发起或合并 PR、发版与部署上线',
  ],
  bots_rules_cat_destructive_cleanup: ['Destructive deletion & cleanup', '破坏性删除与清理'],
  bots_rules_cat_destructive_cleanup_desc: [
    'Delete files, chats, branches, worktrees, or scheduled tasks',
    '删除文件、会话、分支、工作树、定时任务或重置改动',
  ],
  bots_rules_cat_account_and_sensitive: ['Credentials, proxy & security', '凭据、代理与安全设置'],
  bots_rules_cat_account_and_sensitive_desc: [
    'Sign out, overwrite keys, or change proxy and global permissions',
    '退出账号、覆盖密钥、改代理或全局权限规则',
  ],
  bots_rules_toggle_rule_aria: ['Toggle rule: {rule}', '切换规则启用状态：{rule}'],
  bots_rules_tier_group_aria: ['Execution tier for {rule}', '{rule}的执行档位'],
  bots_rules_note_btn_aria: ['Edit note for {rule}', '编辑规则补充说明：{rule}'],
  bots_rules_note_placeholder: ['Optional boundary note (e.g. draft locally, never push main)…', '补充简短边界说明（如：仅写本地草稿，禁推远端）…'],
  bots_rules_note_done: ['Done', '完成'],
  bots_rules_add_btn: ['Add custom rule', '添加自定义规则'],
  bots_rules_add_label_placeholder: ['Action description (e.g. Reply to public comments)…', '动作描述（如：回复公开评论、推送发布分支）…'],
  bots_rules_add_scope_label: ['Runtime interception scope', '运行时拦截归类'],
  bots_rules_add_scope_auto: ['Auto-detect from rule text', '按规则文本自动识别'],
  bots_rules_add_scope_prompt_only: ['Prompt guidance only', '仅提示词约束'],
  bots_rules_add_confirm: ['Add', '添加'],
  bots_rules_add_cancel: ['Cancel', '取消'],
  bots_rules_delete_custom_aria: ['Remove custom rule: {rule}', '移除自定义规则：{rule}'],
  bots_rules_disabled_badge: ['Uses baseline', '跟随默认策略'],
}

for (const [key, [en, zh]] of Object.entries(BOT_STANDING_RULES_MESSAGES)) {
  I18N.en[key] = en
  I18N.zh[key] = zh
}
