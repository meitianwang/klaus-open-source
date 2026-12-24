import { officePreviewEn, officePreviewZh } from './office-preview-messages'
import { approvalReviewEn, approvalReviewZh } from './approval-review-messages'
// Klaus 桌面端 UI 文案字典（中/英）。Batch 3 起为唯一来源：
// js/i18n.js 与 React 侧 useT() 都从这里取。平台差异项在 i18n.js 里就地改写。
//
// 功能引导（更新卡 / 分步蒙层）的文案单独放在
// ./feature-onboarding-messages 再展开进来：本文件是多功能同时编辑的热点，
// 一块几十行的键堆在末尾最容易撞车。
import { featureOnboardingEn, featureOnboardingZh } from './feature-onboarding-messages'
import { planningEn, planningZh } from './planning-messages'
import { updateEn, updateZh } from './update-messages'
import { sessionRecoveryEn, sessionRecoveryZh } from './session-recovery-messages'
import { pluginTransferEn, pluginTransferZh } from './plugin-transfer-messages'
import { profileEn, profileZh } from './profile-messages'
import { antigravityEn, antigravityZh } from './antigravity-messages'
import { traeEn, traeZh } from './trae-messages'
import { kiroEn, kiroZh } from './kiro-messages'
import { voiceChatEn, voiceChatZh } from '../chat/voice-chat/messages'
import { changesEn, changesZh } from './changes-messages'
import { deviceStorageEn, deviceStorageZh } from './device-storage-messages'
import { contextUsageEn, contextUsageZh } from './context-usage-messages'
import { networkProxyEn, networkProxyZh } from './network-proxy-messages'
import { model3dEn, model3dZh } from './model3d-messages'
import { remoteDeviceEn, remoteDeviceZh } from './remote-device-messages'
import { botsEn, botsZh } from './bots-messages'
import { cronEn, cronZh } from './cron-messages'
import { sidebarEn, sidebarZh } from './sidebar-messages'
import { instructionsEn, instructionsZh } from './instructions-messages'
import { skillModeEn, skillModeZh } from './skill-mode-messages'
import { sideTaskCrossReferenceEn, sideTaskCrossReferenceZh } from './side-task-cross-reference-messages'
import { rewindDialogEn, rewindDialogZh } from './rewind-dialog-messages'
import { fileDropEn, fileDropZh } from './file-drop-messages'

import { coreEn } from './messages-en'
import { coreZh } from './messages-zh'

export const I18N: { en: Record<string, string>; zh: Record<string, string> } = {
  en: {
    ...officePreviewEn,
    ...voiceChatEn,
    ...featureOnboardingEn,
    ...planningEn,
    ...updateEn,
    ...sessionRecoveryEn,
    ...pluginTransferEn,
    ...profileEn,
    ...antigravityEn,
    ...traeEn,
    ...kiroEn,
    ...changesEn,
    ...approvalReviewEn,
    ...deviceStorageEn,
    ...contextUsageEn,
    ...networkProxyEn,
    ...remoteDeviceEn,
    ...model3dEn,
    ...botsEn,
    ...cronEn,
    ...sidebarEn,
    ...instructionsEn,
    ...skillModeEn,
    ...sideTaskCrossReferenceEn,
    ...rewindDialogEn,
    ...fileDropEn,
    ...coreEn,
  },
  zh: {
    ...officePreviewZh,
    ...voiceChatZh,
    ...featureOnboardingZh,
    ...planningZh,
    ...updateZh,
    ...sessionRecoveryZh,
    ...pluginTransferZh,
    ...profileZh,
    ...antigravityZh,
    ...traeZh,
    ...kiroZh,
    ...changesZh,
    ...approvalReviewZh,
    ...deviceStorageZh,
    ...contextUsageZh,
    ...networkProxyZh,
    ...remoteDeviceZh,
    ...model3dZh,
    ...botsZh,
    ...cronZh,
    ...sidebarZh,
    ...instructionsZh,
    ...skillModeZh,
    ...sideTaskCrossReferenceZh,
    ...rewindDialogZh,
    ...fileDropZh,
    ...coreZh,
  },
}
