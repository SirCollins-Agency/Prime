import { RERANKER_MODEL } from "@/utils/models/defaults";
import * as RNFS from '@dr.pogodin/react-native-fs';
import { downloadFileAtomic } from "@/utils/fs/atomicDownload";
import NetInfo from "@react-native-community/netinfo";
import { Alert } from "react-native";
import i18n from "@/i18n";
import rerankerContext from "@/utils/models/rerankerContext";
import { selectTools, type SelectableTool } from "./toolSelector";

type ToolDefinition = SelectableTool & {
    type: 'function';
    function: {
        name: string;
        description?: string;
        parameters: {
            type: 'object';
            properties: { [key: string]: any };
            required: readonly string[];
        };
    };
};

type RerankerOptions = {
    /** User prompt to rank tools against */
    prompt: string;
    /** Tools to rerank */
    tools: ToolDefinition[];
    /** Max tools to return after reranking */
    topN: number;
    /** Callback for UI status updates */
    onStatus?: (message: string) => void;
};

const LEGACY_MODEL_DIRECTORY = `${RNFS.DocumentDirectoryPath}/models/gguf/sinjab/ms-marco-MiniLM-L6-v2-Q8_0-GGUF`;

/**
 * Optional cross-encoder tool reranker (`jina-reranker-v1-tiny-en`, ~37 MB) on top of the fast
 * deterministic lexical selector.
 *
 * Selection never downloads a model: when the reranker is missing, `rerank` returns the lexical
 * selection. The explicit `downloadModel()` is only called from user-initiated UI (Offline
 * Readiness panel). The shared reranker context is reused between calls and unloaded when idle.
 */
export default class ToolReranker {
    static instance: ToolReranker;

    private modelPath = rerankerContext.path;
    private downloading: Promise<boolean> | null = null;

    constructor() {
        if (ToolReranker.instance) return ToolReranker.instance;
        ToolReranker.instance = this;
    }

    private log(text: string, ...args: any[]) {
        console.log(`\x1b[36m[ToolReranker]\x1b[0m ${text}`, ...args);
    }

    /** Check whether the optional reranker model has already been downloaded. */
    async isModelReady(): Promise<boolean> {
        return rerankerContext.isModelReady();
    }

    /** Delete the ms-marco-MiniLM-L6-v2 model that older versions downloaded. */
    async removeLegacyModel(): Promise<void> {
        try {
            if (await RNFS.exists(LEGACY_MODEL_DIRECTORY)) await RNFS.unlink(LEGACY_MODEL_DIRECTORY);
        } catch (error) {
            this.log('Failed to remove legacy reranker model', error);
        }
    }

    /**
     * Explicitly download the reranker model. Only call from a user action.
     * Returns true on success. Prompts on cellular data. Concurrent calls share one download.
     */
    downloadModel(): Promise<boolean> {
        if (!this.downloading) {
            this.downloading = this.runDownload().finally(() => { this.downloading = null; });
        }
        return this.downloading;
    }

    private async runDownload(): Promise<boolean> {
        try {
            if (await RNFS.exists(this.modelPath)) return true;

            const netState = await NetInfo.fetch();
            if (netState.type === 'cellular') {
                const confirmed = await new Promise<boolean>((resolve) => {
                    Alert.alert(
                        i18n.t('tools.reranker.download_required_title'),
                        i18n.t('tools.reranker.download_required_message', { size: RERANKER_MODEL.size }),
                        [
                            { text: i18n.t('common.cancel'), style: 'cancel', onPress: () => resolve(false) },
                            { text: i18n.t('common.download'), onPress: () => resolve(true) },
                        ]
                    );
                });
                if (!confirmed) return false;
            }

            const directory = this.modelPath.split('/').slice(0, -1).join('/');
            await RNFS.mkdir(directory);
            this.log(`Downloading reranker model (${RERANKER_MODEL.size})...`);
            await downloadFileAtomic({
                fromUrl: RERANKER_MODEL.tag,
                toFile: this.modelPath,
                progress: (res) => {
                    const pct = ((res.bytesWritten / res.contentLength) * 100).toFixed(0);
                    this.log(`Download progress: ${pct}%`);
                },
            });
            this.log('Reranker model downloaded');
            return true;
        } catch (error) {
            this.log('Failed to download reranker model', error);
            return false;
        }
    }

    /** Deletes the downloaded reranker file (user action from Offline Readiness). */
    async deleteModel(): Promise<boolean> {
        try {
            await rerankerContext.release();
            if (await RNFS.exists(this.modelPath)) await RNFS.unlink(this.modelPath);
            return true;
        } catch (error) {
            this.log('Failed to delete reranker model', error);
            return false;
        }
    }

    /**
     * Cross-encoder document for a tool definition (name + description + parameter descriptions).
     */
    private toolToDocument(tool: ToolDefinition): string {
        const fn = tool.function;
        const parts = [fn.name];
        if (fn.description) parts.push(fn.description);

        const props = fn.parameters?.properties;
        if (props) {
            for (const [key, schema] of Object.entries(props)) {
                const desc = schema?.description;
                if (desc) parts.push(`${key}: ${desc}`);
            }
        }
        return parts.join(' - ').slice(0, 512);
    }

    /**
     * Selects the top-N tools. Uses the fast lexical selector first; if the optional local
     * reranker model is already downloaded, its scores refine that ranking. Never downloads.
     */
    async rerank({ prompt, tools, topN, onStatus }: RerankerOptions): Promise<ToolDefinition[]> {
        if (tools.length <= topN) return tools;

        if (await rerankerContext.isModelReady()) {
            try {
                onStatus?.(i18n.t('tools.reranker.status_selecting'));
                const startTime = Date.now();
                const documents = tools.map((tool) => this.toolToDocument(tool));
                const reranked = await rerankerContext.rerank(prompt, documents);
                if (reranked) {
                    const scored = reranked.map((entry) => ({
                        tool: tools[entry.index],
                        score: entry.score,
                        originalIndex: entry.index,
                    }));
                    scored.sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex);
                    this.log(`Reranked ${tools.length} tools in ${Date.now() - startTime}ms → ${Math.min(topN, tools.length)}`);
                    return scored.slice(0, topN).map((entry) => entry.tool);
                }
            } catch (error) {
                this.log('Reranking failed, using lexical selector', error);
            }
        }

        // Fast deterministic fallback (and primary selector when the optional model is absent).
        return selectTools(tools, prompt, { topN });
    }
}
