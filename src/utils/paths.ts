/** Prime-owned links shown in the app. Functional legacy endpoints live in PATHS below. */
export const PRIME_URLS = {
  website: 'https://prime.app',
  github: 'https://github.com/SirCollins-Agency/Prime',
  community: 'https://prime.app/community',
  terms: 'https://prime.app/legal/terms',
  privacy: 'https://prime.app/legal/privacy',
} as const;

export const PATHS = {
  onboarding: {
    welcome: 'Welcome',
    model_selection: 'ModelSelection',
    survey: 'Survey',
    data_handling: 'DataHandling',
  },
  home: 'Home',
  workspace_chat: 'WorkspaceChat',
  workspace_settings: 'WorkspaceSettings',
  user_settings: 'UserSettings',
  scheduled_jobs: 'ScheduledJobs',
  developer: {
    home: 'DevToolsMenu',
  },

  connect_to_instance: 'ConnectToInstance',

  // Legacy compatibility endpoints retained so existing update/update-check infrastructure works.
  remote_version_url: 'https://cdn.anythingllm.com/mobile/latest/version.txt',
  // Uses the retained legacy applicationId so the store listing matches the installed app.
  google_play_store: 'https://play.google.com/store/apps/details?id=com.anythingllm',
  github_new_issue: `${PRIME_URLS.github}/issues/new`,
};