import { field, json, lazy, text } from '@nozbe/watermelondb/decorators';
import { database } from '@/database';
import slugify from 'slugify';
import { Q, Model } from '@nozbe/watermelondb';
import { generateUUID } from '@/utils/constants';
import WorkspaceThread, { WorkspaceThreadType } from './WorkspaceThread';
import Document from './Document';
import uiStore from '@/store/UIStore';
import Memory from './Memory';
import WorkspaceChatSummary from './WorkspaceChatSummary';
import PrimeExternal from '@/utils/PrimeExternal';
import Telemetry from '@/utils/Telemetry';
import { AUTO_CONTEXT_LENGTH, getDefaultContextLength, isAutoContextLength } from '@/utils/contextLength';
import i18n from '@/i18n';

export type WorkspaceType = {
  name: string;
  slug: string;
  createdAt: number;
  systemPrompt: string;
  /** `null` means no override - the provider/model default is used and the param is omitted from requests. */
  temperature: number | null;
  contextLength: number;
  /** True when contextLength is Auto (model/device derived). Existing low-context workspaces migrate to Auto. */
  contextLengthAuto: boolean;
  /**
   * Max tool calls the agent may run for one reply. `null` = the provider type's default
   * (see `Workspace.defaultMaxToolCalls`), `0` = no limit.
   */
  maxToolCalls: number | null;
  isRemote: boolean;
  remoteConfig: {
    connectionUrl: string;
    deviceToken: string;
    slug: string; // fk slug in destination
    platform: 'server' | 'desktop';
  };
  threads?: WorkspaceThreadType[];
  /** Check if the remote server is reachable */
  remoteServerReachable: () => Promise<boolean>;
  /** Get the model tag for the workspace from the remote server */
  remoteModelTag: () => Promise<string>;
};

export type WorkspaceDBType = Model & WorkspaceType & {
  threads: {
    fetch: () => Promise<(Model & WorkspaceThreadType)[]>;
  }
};

export default class Workspace extends Model {
  static table = 'workspaces';
  /** In the UI language at the time it is read - it is stored as the name of the workspace being created */
  static get defaultName(): string {
    return i18n.t('new_workspace.default_name');
  }
  static defaultSystemPrompt = `You are a helpful assistant that can answer questions and help with tasks.`;

  /**
   * `null` = no override. Providers then omit `temperature` from the request so the provider's
   * (or model's) own default applies, without us having to track model-specific temperature rules.
   */
  static defaultTemperature: number | null = null;
  /** Default context setting for new workspaces: Auto (derived from the model and device). */
  static get defaultContextLength(): number {
    return AUTO_CONTEXT_LENGTH;
  }
  /** Legacy RAM-tier fallback, kept for migrations and callers without model metadata. */
  static get fallbackContextLength(): number {
    return getDefaultContextLength();
  }
  static maxSystemPromptLength = 10_000;
  /** Tool call cap applied when the workspace has no explicit `maxToolCalls` */
  static defaultMaxToolCalls = { cloud: 10, onDevice: 5 };

  /**
   * Resolves the tool call cap for one reply. Returns `null` when there is no cap. The default
   * depends on the provider type at chat time, so it is never stored on the workspace.
   */
  static maxToolCallsFor(workspace: Pick<WorkspaceType, 'maxToolCalls'> | null | undefined, providerType: 'on-device' | 'cloud'): number | null {
    const value = workspace?.maxToolCalls;
    if (value === 0) return null;
    if (typeof value === 'number' && value > 0) return value;
    return providerType === 'on-device' ? Workspace.defaultMaxToolCalls.onDevice : Workspace.defaultMaxToolCalls.cloud;
  }

  static writableFields = {
    name: {
      validate: (value: string) => {
        let error = '';
        if (typeof value !== 'string') error = i18n.t('misc.validation.name_not_string');
        if (!value) error = i18n.t('misc.validation.name_required');
        if (value.length < 3) error = i18n.t('misc.validation.name_too_short', { count: 3 });
        if (value.length > 100) error = i18n.t('misc.validation.name_too_long', { count: 100 });
        return { valid: !error, error };
      },
    },
    systemPrompt: {
      validate: (value: string) => {
        let error = '';
        if (typeof value !== 'string') error = i18n.t('misc.validation.system_prompt_not_string');
        if (!value) error = i18n.t('misc.validation.system_prompt_required');
        if (value.length < 10) error = i18n.t('misc.validation.system_prompt_too_short', { count: 10 });
        if (value.length > Workspace.maxSystemPromptLength) error = i18n.t('misc.validation.system_prompt_too_long', { count: Workspace.maxSystemPromptLength });
        return { valid: !error, error };
      },
    },
    temperature: {
      validate: (value: number | null) => {
        let error = '';
        if (value === null) return { valid: true, error }; // null = use the provider default
        if (typeof value !== 'number' || isNaN(Number(value))) error = i18n.t('misc.validation.temperature_not_number');
        else if (value < 0 || value > 1) error = i18n.t('misc.validation.temperature_range', { min: 0, max: 1 });
        return { valid: !error, error };
      },
    },
    maxToolCalls: {
      validate: (value: number | null) => {
        let error = '';
        if (value === null) return { valid: true, error }; // null = provider type default
        if (typeof value !== 'number' || !Number.isInteger(value)) error = i18n.t('misc.validation.max_tool_calls_not_integer');
        else if (value < 0) error = i18n.t('misc.validation.max_tool_calls_min');
        return { valid: !error, error };
      },
    },
    contextLength: {
      validate: (value: number) => {
        let error = '';
        const numValue = Number(value);
        if (typeof value !== 'number' || isNaN(numValue)) error = i18n.t('misc.validation.context_length_not_number');
        // 0 (or auto) means Auto - all other values must be a usable window.
        if (numValue !== AUTO_CONTEXT_LENGTH && numValue <= 50) error = i18n.t('misc.validation.context_length_min', { min: 50 });
        return { valid: !error, error };
      },
    },
  }

  static associations = {
    threads: { type: 'has_many' as const, foreignKey: 'workspace_slug' },
    // Documents(?) - we usually just fetch by the workspace slug directly and not through the workspace model
  }

  @lazy
  threads = this.collections
    .get('workspace_threads')
    // @ts-ignore
    .query(Q.where('workspace_slug', this.slug));

  @text('name') name!: string;
  @text('slug') slug!: string; // unique!!
  @text('system_prompt') systemPrompt!: string;
  @field('temperature') temperature!: number | null;
  @field('context_length') contextLength!: number;
  @field('context_length_auto') contextLengthAuto!: boolean | null;
  @field('max_tool_calls') maxToolCalls!: number | null;
  @field('is_remote') isRemote!: boolean;
  @json('remote_config', (json: any) => json) remoteConfig!: WorkspaceType['remoteConfig'];
  @field('created_at') createdAt!: number;

  static log(message: any, ...args: any[]) {
    console.log(`\x1b[32m[db:Workspace]\x1b[0m`, message, ...args)
  }

  static toWorkspaceObject(data: any): WorkspaceType {
    const { name, slug, createdAt, systemPrompt, temperature, contextLength, contextLengthAuto, maxToolCalls = null, isRemote = false, remoteConfig = null } = data;
    // Rows written before Auto existed have no flag. Low/default context values from those versions
    // migrate to Auto; larger explicit values (4k+) keep their setting.
    const resolvedAuto = contextLengthAuto === null || contextLengthAuto === undefined
      ? isAutoContextLength(contextLength) || (typeof contextLength === 'number' && contextLength > 0 && contextLength <= 2048)
      : !!contextLengthAuto;
    return {
      name: name,
      slug: slug,
      systemPrompt,
      temperature,
      contextLength: resolvedAuto ? AUTO_CONTEXT_LENGTH : contextLength,
      contextLengthAuto: resolvedAuto,
      maxToolCalls: maxToolCalls ?? null,
      isRemote,
      remoteConfig,
      threads: [],
      createdAt,

      remoteServerReachable: async (): Promise<boolean> => {
        if (!isRemote || !remoteConfig) return false;
        try {
          const external = new PrimeExternal(remoteConfig.connectionUrl, remoteConfig.deviceToken);
          const response = await external.tokenIsApproved();
          return response;
        } catch (error) {
          return false;
        }
      },

      remoteModelTag: async (): Promise<string> => {
        if (!isRemote || !remoteConfig) return '';
        try {
          const external = new PrimeExternal(remoteConfig.connectionUrl, remoteConfig.deviceToken);
          const response = await external.sendCommand('model-tag', { workspaceSlug: remoteConfig.slug });
          return response.model;
        } catch (error) {
          return '';
        }
      },
    };
  }

  /**
  * Find the first workspace by a given set of where clauses
  * @param where - An array of where clauses
  * @returns The first workspace with the WorkspaceType interface
  */
  static async first(where: { field: string, value: string }[] = []): Promise<WorkspaceType | null> {
    const workspace = await this.get(where);
    if (!workspace || workspace.length === 0) return null;
    return this.toWorkspaceObject(workspace[0]);
  }

  /**
   * Find workspaces by a given set of where clauses
   * @param where - An array of where clauses
   * @returns An array of workspaces with the WorkspaceType interface
   */
  static async find(where: { field: string, value: any }[] = [], withThreads: boolean = false): Promise<WorkspaceType[]> {
    const workspaces = await this.get(where);
    if (!workspaces) return [];

    if (withThreads) {
      const workspacesWithThreads = await Promise.all((workspaces).map(async (workspace) => {
        const threads = await workspace.threads.fetch().then((threads) => threads.map((thread) => WorkspaceThread.toWorkspaceThreadObject(thread)));
        return { ...this.toWorkspaceObject(workspace), threads };
      }));
      return workspacesWithThreads;
    }

    return workspaces.map((workspace) => this.toWorkspaceObject(workspace));
  }

  /**
   * Returns watermelon db model instances by a given set of where clauses
   */
  static async get(where: { field: string, value: string }[] = []): Promise<WorkspaceDBType[] | null> {
    const workspaces = await database.get(Workspace.table).query(
      where.map(({ field, value }) => Q.where(field, value))
    ).fetch();
    if (workspaces.length === 0) return null;
    return workspaces as WorkspaceDBType[];
  }

  static async create({ name }: { name: string }): Promise<any> {
    let slug = slugify(name).toLowerCase();
    let existingWorkspace = await Workspace.first([{ field: 'slug', value: slug }]);
    if (existingWorkspace) slug = slugify(name + generateUUID()).toLowerCase();

    const nameValidation = Workspace.writableFields.name.validate(name);
    if (!nameValidation.valid) throw new Error(nameValidation.error);

    let newWorkspace: any;
    await database.write(async () => {
      newWorkspace = await database.get(Workspace.table).create((workspace: any) => {
        workspace.name = name;
        workspace.slug = slug;
        workspace.systemPrompt = Workspace.defaultSystemPrompt;
        workspace.temperature = Workspace.defaultTemperature; // null - inherit the provider default
        workspace.contextLength = AUTO_CONTEXT_LENGTH;
        workspace.contextLengthAuto = true;
        workspace.maxToolCalls = null; // provider type default
        workspace.isRemote = false;
        workspace.remoteConfig = null;
        workspace.createdAt = Date.now();
      });
    });
    newWorkspace = this.toWorkspaceObject(newWorkspace);

    // Create a new thread for the workspace on creation
    Telemetry.logEvent(Telemetry.CUSTOM_EVENTS.ACTIONS.WORKSPACE_CREATED);
    const thread = await WorkspaceThread.create({ workspaceSlug: slug });
    return {
      ...newWorkspace,
      threads: [thread],
    };
  }

  static async update(where: { field: string, value: string }[] = [], updates: Partial<WorkspaceType>): Promise<WorkspaceType | null> {
    try {
      const workspace = (await Workspace.get(where))?.[0] as WorkspaceDBType;
      if (!workspace) throw new Error('Workspace not found');

      let validatedFields: Partial<WorkspaceType> = {};
      for (const [key, value] of Object.entries(updates)) {
        const validation = Workspace.writableFields[key].validate(value);
        if (!validation.valid) throw new Error(validation.error);
        validatedFields[key] = value;
      }

      let updatedWorkspace: any = workspace;
      this.log(`updating workspace ${workspace.slug}`, validatedFields);
      await database.write(async () => {
        updatedWorkspace = await workspace.update((ws: any) => {
          Object.assign(ws, validatedFields);
          if (Object.prototype.hasOwnProperty.call(validatedFields, 'contextLength')) {
            const value = Number(validatedFields.contextLength);
            const auto = isAutoContextLength(value);
            ws.contextLength = auto ? AUTO_CONTEXT_LENGTH : value;
            ws.contextLengthAuto = auto;
          }
          return Workspace.toWorkspaceObject(ws);
        });
      });

      // Emit the updated workspace to the UI if useWorkspace hook is listening
      uiStore.emitter.emit('workspaceUpdate', { type: 'update', details: { workspace: updatedWorkspace } });
      return updatedWorkspace;
    } catch (error) {
      console.error('Error updating workspace:', error);
      return null;
    }
  }

  static async delete(where: { field: string, value: string }[] = []): Promise<any> {
    try {
      if (where.length === 0) throw new Error('No where clauses provided');

      const workspaces = await this.get(where);
      if (!workspaces || workspaces.length === 0) throw new Error('No workspaces found for query');

      const workspaceSlugs: string[] = workspaces.map((ws) => (ws as WorkspaceDBType).slug);
      await database.write(async () => {
        this.log(`deleting ${workspaces.length} workspaces`, where);
        await database.batch(workspaces.map((ws) => ws.prepareDestroyPermanently()));
        this.log(`deleted ${workspaces.length} workspaces`, where);
        return true;
      });

      // Threads cascade to their chats, which in turn remove the generated files they produced.
      // Documents cascade to their vectors and the processed text on disk.
      for (const wsSlug of workspaceSlugs) {
        await WorkspaceThread.delete([{ field: 'workspace_slug', value: wsSlug }]);
        // Threads take their summaries with them - this catches any left by a thread deleted earlier.
        await WorkspaceChatSummary.delete([{ field: 'workspace_slug', value: wsSlug }]);
        await Document.delete([{ field: 'workspace_slug', value: wsSlug }], true);
      }
      await Memory.deleteForWorkspaces(workspaceSlugs);

      this.log(`${workspaceSlugs.length} workspaces, children threads, and dependent documents/vectors/memories successfully deleted`);
      return true;
    } catch (error) {
      console.error('Error deleting workspace:', error);
      return false;
    }
  }

  static async deleteAll() {
    const workspaces = await this.get();
    if (!workspaces || workspaces.length === 0) return true;
    await database.write(async () => {
      this.log(`deleting ${workspaces.length} workspaces`);
      await database.batch(workspaces.map((ws) => ws.prepareDestroyPermanently()));
    });
    await WorkspaceChatSummary.deleteAll();
    return true;
  }

  /**
   * Create a workspace without the default values
   * @param data - The data to create the workspace with
   * @returns The created workspace
   */
  static async directCreate(data: Partial<WorkspaceType>): Promise<WorkspaceType> {
    let newWorkspace: any;
    await database.write(async () => {
      newWorkspace = await database.get(Workspace.table).create((workspace: any) => {
        Object.assign(workspace, data);
        if (!workspace.name) workspace.name = Workspace.defaultName;
        if (!workspace.slug) workspace.slug = slugify(workspace.name).toLowerCase();
        if (!workspace.systemPrompt) workspace.systemPrompt = Workspace.defaultSystemPrompt;
        if (workspace.temperature === undefined) workspace.temperature = Workspace.defaultTemperature;
        if (workspace.contextLength === undefined) workspace.contextLength = AUTO_CONTEXT_LENGTH;
        if (workspace.contextLengthAuto === undefined) {
          workspace.contextLengthAuto = data.contextLengthAuto ?? isAutoContextLength(workspace.contextLength);
        }
        if (!workspace.isRemote) workspace.isRemote = data.isRemote ?? false;
        if (!workspace.remoteConfig) workspace.remoteConfig = data.remoteConfig ?? null;
        workspace.createdAt = Date.now();
      });
    });
    newWorkspace = this.toWorkspaceObject(newWorkspace);
    return newWorkspace;
  }
}
