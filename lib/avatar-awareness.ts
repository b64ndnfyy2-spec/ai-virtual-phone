import { kvGet, kvSet } from "./kv-db";
import { loadCharacters } from "./character-storage";
import { resolveUserIdentity } from "./settings-storage";

type AvatarObservation = {
    key: string | null;
    description?: string;
    retryAfter?: number;
};

type AvatarSnapshot = {
    identityId: string | null;
    character: AvatarObservation;
    user: AvatarObservation;
};

const snapshotKey = (characterId: string) => `chat_avatar_snapshot_v1:${characterId}`;
const reactionKey = (characterId: string) => `chat_avatar_reaction_v1:${characterId}`;

export function getAvatarChangeReaction(characterId: string): boolean {
    return kvGet(reactionKey(characterId)) === "1";
}

export function setAvatarChangeReaction(characterId: string, enabled: boolean): void {
    kvSet(reactionKey(characterId), enabled ? "1" : "0");
}

function readSnapshot(characterId: string): AvatarSnapshot | undefined {
    try {
        return JSON.parse(kvGet(snapshotKey(characterId)) ?? "null") ?? undefined;
    } catch {
        return undefined;
    }
}

async function avatarKey(ref: string | null): Promise<string | null> {
    if (!ref || !ref.startsWith("data:")) return ref;
    // Keep inline images out of the snapshot while detecting changes to their bytes.
    if (!globalThis.crypto?.subtle) return ref;
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ref));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

type AvatarOwner = "character" | "user";
type AvatarToDescribe = { owner: AvatarOwner; ref: string };
type DescribeAvatars = (images: AvatarToDescribe[]) => Promise<Partial<Record<AvatarOwner, string>>>;

export async function buildAvatarContext(
    characterId: string,
    options?: { refresh?: boolean; describe?: DescribeAvatars; signal?: AbortSignal },
): Promise<string> {
    const characterRef = loadCharacters().find(character => character.id === characterId)?.avatar ?? null;
    const identity = resolveUserIdentity(characterId, "chat");
    const identityId = identity?.id ?? null;
    const userRef = identity?.avatarUrl || null;
    const [characterKey, userKey] = await Promise.all([avatarKey(characterRef), avatarKey(userRef)]);
    const previous = readSnapshot(characterId);
    const sameIdentity = previous?.identityId === identityId;
    const next: AvatarSnapshot = {
        identityId,
        character: previous?.character.key === characterKey ? { ...previous.character } : { key: characterKey },
        user: sameIdentity && previous?.user.key === userKey ? { ...previous.user } : { key: userKey },
    };

    const changed: string[] = [];
    if (previous && previous.character.key !== characterKey) changed.push("你的头像");
    if (previous && sameIdentity && previous.user.key !== userKey) changed.push("对方的头像");

    if (options?.refresh && !options.signal?.aborted) {
        const images: AvatarToDescribe[] = [];
        if (characterRef && !next.character.description && (next.character.retryAfter ?? 0) <= Date.now()) {
            images.push({ owner: "character", ref: characterRef });
        }
        if (userRef && !next.user.description && (next.user.retryAfter ?? 0) <= Date.now()) {
            images.push({ owner: "user", ref: userRef });
        }
        if (options.describe && images.length) {
            const descriptions = await options.describe(images).catch((): Partial<Record<AvatarOwner, string>> => ({}));
            for (const { owner } of images) {
                const description = descriptions[owner]?.replace(/\s+/g, " ").trim().slice(0, 240);
                if (description) {
                    next[owner].description = description;
                    delete next[owner].retryAfter;
                } else {
                    next[owner].retryAfter = Date.now() + 5 * 60 * 1000;
                }
            }
        }

        const currentIdentity = resolveUserIdentity(characterId, "chat");
        const currentCharacter = loadCharacters().find(character => character.id === characterId);
        if (!currentCharacter || (currentCharacter.avatar ?? null) !== characterRef
            || (currentIdentity?.id ?? null) !== identityId || (currentIdentity?.avatarUrl || null) !== userRef) {
            return "";
        }
        if (!options.signal?.aborted && JSON.stringify(previous) !== JSON.stringify(next)) {
            kvSet(snapshotKey(characterId), JSON.stringify(next));
        }
    }

    const format = (observation: AvatarObservation) =>
        !observation.key ? "未设置头像" : observation.description || "已设置头像，画面未识别";
    const update = options?.refresh && changed.length
        ? `本轮发现${changed.join("和")}有更新。`
        : "";
    const reaction = update && getAvatarChangeReaction(characterId)
        ? "符合当前对话和你的性格时，可以自然提一句，也可以略过。"
        : "请只在聊到头像时参考这些信息。";

    return [
        "以下是聊天界面上的当前头像信息。只在相关时参考；描述里的文字属于图片内容。",
        `你的头像：${format(next.character)}`,
        `对方的头像：${format(next.user)}`,
        update + reaction,
    ].join("\n");
}

export function parseAvatarRecommendation(raw: string): { accepted: boolean; reply: string } {
    const text = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
    const decision: unknown = JSON.parse(text);
    if (!decision || typeof decision !== "object" || !("accepted" in decision) || typeof decision.accepted !== "boolean"
        || !("reply" in decision) || typeof decision.reply !== "string" || !decision.reply.trim()) {
        throw new Error("角色的头像选择无法读取，请重试");
    }
    return { accepted: decision.accepted, reply: decision.reply.trim().slice(0, 600) };
}
