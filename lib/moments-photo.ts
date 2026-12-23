import { getChatImageFromIndexedDB, saveChatImageToIndexedDB } from "./chat-asset-storage";
import { loadChatMessages, type ChatMessage, type ChatSession } from "./chat-storage";
import { kvGet, kvRemoveIfValue, kvSetAsync } from "./kv-db";
import { isMediaStoreRef, loadMediaBlob } from "./media-cache-storage";
import { updateMomentPost } from "./moments-storage";
import { loadImageGenerationSettings } from "./settings-storage";

type RecommendedPhoto = { assetId: string; messageId: string; sessionId: string };
const pendingRecommendations = new Map<string, symbol>();
const recommendationKey = (characterId: string) => `aiphone.moments.recommended-photo.${characterId}`;

export function getRecommendedMomentPhoto(session: ChatSession): RecommendedPhoto | null {
    if (session.isGroup || session.isBlacklisted) return null;
    try {
        const raw = kvGet(recommendationKey(session.contactId));
        const photo = raw ? JSON.parse(raw) : null;
        return typeof photo?.assetId === "string" && typeof photo.messageId === "string" && photo.sessionId === session.id
            ? photo : null;
    } catch {
        return null;
    }
}

export function isMomentRecommendationImage(message: ChatMessage): boolean {
    return message.role === "user" && !message.isRetracted && Boolean(message.mediaUrl)
        && (message.mediaType === "image" || (message.mediaType === "media_file" && message.mediaData?.fileType === "image"));
}

export async function recommendMomentPhoto(session: ChatSession, message: ChatMessage): Promise<boolean> {
    if (session.isGroup || session.isBlacklisted || !session.contactId || session.id !== message.sessionId || !isMomentRecommendationImage(message)) {
        throw new Error("只能在角色私聊里推荐你发的照片");
    }
    const characterId = session.contactId;
    const selection = Symbol();
    pendingRecommendations.set(characterId, selection);
    try {
        const ref = message.mediaUrl!;
        let blob: Blob | undefined;
        if (isMediaStoreRef(ref)) {
            blob = (await loadMediaBlob(ref))?.blob;
        } else {
            const url = ref.startsWith("asset://") ? await getChatImageFromIndexedDB(ref.slice(8)) : ref;
            if (url && /^(?:data:image\/|https?:\/\/|blob:)/i.test(url)) {
                const response = await fetch(url);
                if (response.ok) blob = await response.blob();
            }
        }
        if (!blob?.type.startsWith("image/") || !blob.size) throw new Error("找不到原图，请重新发送后再推荐");
        const assetId = await saveChatImageToIndexedDB(blob);
        if (pendingRecommendations.get(characterId) !== selection) return false;
        await kvSetAsync(recommendationKey(characterId), JSON.stringify({ assetId, messageId: message.id, sessionId: session.id }));
        return true;
    } finally {
        if (pendingRecommendations.get(characterId) === selection) pendingRecommendations.delete(characterId);
    }
}

export async function forgetRecommendedMomentPhoto(session: ChatSession, assetId: string): Promise<boolean> {
    if (getRecommendedMomentPhoto(session)?.assetId !== assetId) return false;
    const key = recommendationKey(session.contactId);
    const current = kvGet(key);
    return current !== null && await kvRemoveIfValue(key, current);
}

export function getActiveMomentPhotoRecommendation(session: ChatSession): RecommendedPhoto | null {
    const photo = getRecommendedMomentPhoto(session);
    if (!photo) return null;
    const message = loadChatMessages(session.id).find(item => item.id === photo.messageId);
    if (message && isMomentRecommendationImage(message)) return photo;
    void forgetRecommendedMomentPhoto(session, photo.assetId)
        .catch(error => console.warn("[Moments] Stale photo recommendation cleanup failed:", error));
    return null;
}

export const MOMENT_PHOTO_DECISION_TAGS = ["moment_photo_publish", "moment_photo_decline"] as const;

export function momentPhotoReferenceHint(characterId: string, userName?: string): string {
    const settings = loadImageGenerationSettings();
    if (!settings.enabled || settings.provider === "novelai" || !settings.momentUserReferences?.[characterId]?.assetId) return "";
    const identity = userName || "对话中的用户人设";
    const options = [
        `画面只有${identity}时用 [照片:使用用户参考图:描述]`,
        settings.characterReferences[characterId]?.assetId
            ? `你和${identity}同时出镜时用 [照片:使用双人参考图:描述]，并在描述中写清各自的位置和动作`
            : "",
        "你单独出镜时沿用 [照片:使用参考图:描述]，景物用 [照片:不使用参考图:描述]",
    ].filter(Boolean);
    return `朋友圈配图使用以下格式（优先于通用照片格式）：${options.join("；")}。只有描述部分可使用双语。`;
}

const momentPhotoJobs = new Map<string, symbol>();

export function startMomentPhotoJob(postId: string): symbol {
    const job = Symbol(postId);
    momentPhotoJobs.set(postId, job);
    return job;
}

export function isMomentPhotoJobRunning(postId: string): boolean {
    return momentPhotoJobs.has(postId);
}

export function finishMomentPhotoJob(postId: string, job: symbol): boolean {
    if (momentPhotoJobs.get(postId) !== job) return false;
    momentPhotoJobs.delete(postId);
    return true;
}

export async function replaceMomentPhoto(postId: string, file: File): Promise<void> {
    if (!file.type.startsWith("image/") || !file.size) throw new Error("请选择有效的图片文件");
    const assetId = await saveChatImageToIndexedDB(file);
    const updated = updateMomentPost(postId, {
        photoUrl: `asset://${assetId}`,
        photoDescription: undefined,
        photoUseReferenceImage: undefined,
        photoReference: undefined,
        photoGenerationStatus: undefined,
        photoGenerationPrompt: undefined,
        photoGenerationError: undefined,
        photoCompressedAt: undefined,
        photoCleanedAt: undefined,
    });
    if (!updated) throw new Error("原动态已不存在");
    momentPhotoJobs.delete(postId);
    window.dispatchEvent(new CustomEvent("moments-updated"));
}
