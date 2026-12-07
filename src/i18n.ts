export type Language = 'en' | 'pt-BR';

export const en = {
  noticeConflict: 'do-it: "{title}" changed on both sides. The do-it version was kept and your edit was saved as a copy.',
  noticeNotUploadedReadOnly: 'do-it: "{file}" was not uploaded because this connection is read-only.',
  noticeFolderNotUploadedReadOnly: 'do-it: the change to "{folder}" was not uploaded because this connection is read-only.',
  noticeNotUploadedViewer: 'do-it: "{file}" was not uploaded because you are a viewer of its notebook.',
  noticeMovedBackViewer: 'do-it: "{file}" was moved back because you are a viewer of the notebook it was moved to. Its edits were uploaded.',
  noticeMovedBackViewerOnly: 'do-it: "{file}" was moved back because you are a viewer of the notebook it was moved to.',
  noticeVaultRenameDiscarded: 'do-it: "{file}" was renamed or moved in the vault, but it was also changed in do-it, so the do-it change was kept and the vault change was discarded.',
  noticeVaultRenameDiscardedFolder: 'do-it: "{folder}" was renamed or moved in the vault, but it was also changed in do-it, so the do-it change was kept and the vault change was discarded.',
  noticeTooLong: 'do-it: "{file}" is too long for do-it and was not uploaded.',
  noticeDuplicateId: 'do-it: "{file}" had the same id as another file and became a new note.',
  noticeDepth: 'do-it: "{folder}" is nested too deep for do-it notebooks and was skipped.',
  noticeSharedFolder: 'do-it: "{folder}" is in a notebook shared with you, so it was not created in do-it.',
  noticeGeneralProtected: 'do-it: "{folder}" is the General notebook and cannot be renamed or moved from Obsidian.',
  noticeNotOwnerRename: 'do-it: "{folder}" belongs to someone else, so it was not renamed in do-it.',
  noticeParentMismatch: 'do-it: "{folder}" could not be placed where you put it and is at another level in do-it.',
  noticeMoveRefused: 'do-it: "{folder}" cannot be moved there in do-it (the notebook there belongs to someone else, or it would be too deep), so it was moved back.',
  noticeSyncedFolderMissing: 'do-it: the synced folder "{folder}" is missing, so it was not synced. Put it back or change the selection.',
  noticeExcludedFolderMaybeMoved: 'do-it: "{folder}" has the name of a folder you unticked that no longer exists, so it may be that folder after a move and was left unticked. Tick it in the plugin settings to sync it.',
  noticeTrashedWhileEdited: 'do-it: "{file}" was moved to the trash in do-it but has local edits, so it was kept and no longer syncs.',
  noticeMassDelete: 'do-it: {count} files are missing from "{folder}". Nothing was deleted in do-it; sync again once the folder is complete, or confirm the deletion in the plugin settings or with the command "{command}".',
  noticeMassDeleteMany: 'do-it: {count} files are missing from the synced folders. Nothing was deleted in do-it; sync again once they are back, or confirm the deletion in the plugin settings or with the command "{command}".',
  noticeFolderRetired: 'do-it: "{folder}" is no longer synced, because its notebook now syncs into another folder. Its files stay where they are; delete the folder when you no longer need it.',
  noticeFolderUnavailable: 'do-it: "{folder}" cannot be used for this sync: it holds the files of another notebook, or a notebook that moved left it behind. Pick another folder.',
  noticeError: 'do-it: {error}',
  errorSignInAgain: 'Sign in again in the plugin settings.',
  errorOffline: 'No connection. Sync will retry.',
  errorServer: 'The server answered with an error ({status}).',
  errorSignInFailed: 'Sign-in failed. Try again.',
  errorUnexpected: 'Something went wrong. Details are in the developer console.',
  cmdSyncNow: 'Sync now',
  noticeSignedIn: 'do-it: signed in.',
  errorNotSignedIn: 'Sign in to do-it in the plugin settings first.',
  noticeNothingSelected: 'do-it: nothing is selected to sync yet.',
  noticeSyncDone: 'do-it: sync finished. Downloaded: {pulled}. Uploaded: {pushed}.',
  noticeNewNotebookFailed: 'do-it: could not create the notebook "{name}".',
  settingsAccountName: 'Account',
  settingsAccountSignedIn: 'Signed in to do-it.',
  settingsAccountSignedOut: 'Not signed in.',
  settingsSignIn: 'Sign in',
  settingsSignOut: 'Sign out',
  settingsInsecureWarning:
    'This device has no secure storage, so the sign-in token is kept in this plugin\'s data file inside your vault. If the vault is synced or shared with other people, they get access to your do-it account. Sign out before sharing the vault.',
  settingsFoldersHeading: 'Vault folders',
  settingsFoldersDesc: 'Tick a folder to sync its notes with do-it.',
  settingsNotebooksHeading: 'do-it notebooks',
  settingsNotebooksDesc: 'Tick a notebook to sync its notes into a vault folder.',
  settingsNotebooksSignedOut: 'Sign in to choose what syncs.',
  settingsNotebooksLoading: 'Loading notebooks...',
  settingsNotebooksError: 'Could not load notebooks: {error}',
  settingsNoFolders: 'The vault has no folders yet.',
  settingsExpand: 'Expand {name}',
  settingsCollapse: 'Collapse {name}',
  settingsPollName: 'Check for changes every (minutes)',
  settingsPollDesc: 'How often do-it is polled ({min} to {max}). Vault changes sync after a few seconds.',
  settingsLastSync: 'Last sync: {time}',
  settingsLastSyncNever: 'Last sync: never',
  settingsLastError: 'Last error: {error}',
  modalCancel: 'Cancel',
  modalContinue: 'Continue',
  modalConfirm: 'Confirm',
  modalDestTitle: 'Where does it go in do-it?',
  modalDestLabel: 'Destination',
  modalDestDesc: 'The notes in "{folder}" will sync with:',
  modalDestTop: 'All top-level notebooks (each becomes a subfolder)',
  modalDestNew: 'A new notebook',
  modalDestNewName: 'New notebook name',
  modalFolderTitle: 'Which vault folder?',
  modalFolderLabel: 'Folder',
  modalFolderDesc: 'The notes of "{notebook}" will sync into:',
  modalFolderNew: 'A new folder',
  modalFolderNewPath: 'New folder path',
  modalFolderNewPlaceholder: 'Folder/Subfolder',
  modalFolderTaken: 'This folder already syncs, holds the files of another notebook, or was left behind by a notebook that moved. Pick another folder.',
  modalPreviewTitle: 'Review before syncing',
  modalPreviewRefused: 'These will not sync:',
  modalPreviewRefusedDepth: '{path}: nested too deep (a notebook can be at most {max} levels deep).',
  modalPreviewRefusedShared: '{path}: belongs to a notebook someone else owns.',
  modalPreviewRefusedLoose: '{path}: do-it notes need a notebook, so files directly in a folder synced with all top-level notebooks are skipped.',
  noticePreviewFailed: 'do-it: could not build the preview: {error}',
  modalPreviewDown: '{count} notes will be downloaded into the vault.',
  modalPreviewDownOne: '1 note will be downloaded into the vault.',
  modalPreviewUp: '{count} files will be uploaded to do-it.',
  modalPreviewUpOne: '1 file will be uploaded to do-it.',
  cmdConfirmHeldDeletes: "Move missing notes to do-it's Trash",
  settingsHeldDeletes: '{count} notes whose files are missing from the vault were not deleted in do-it.',
  settingsHeldDeletesOne: '1 note whose file is missing from the vault was not deleted in do-it.',
  settingsHeldDeletesConfirm: "Move them to do-it's Trash",
} as const;

export type Key = keyof typeof en;

export const ptBR: Record<Key, string> = {
  noticeConflict: 'do-it: "{title}" mudou nos dois lados. A versão do do-it foi mantida e a sua edição foi salva como cópia.',
  noticeNotUploadedReadOnly: 'do-it: "{file}" não foi enviado porque esta conexão é somente leitura.',
  noticeFolderNotUploadedReadOnly: 'do-it: a alteração em "{folder}" não foi enviada porque esta conexão é somente leitura.',
  noticeNotUploadedViewer: 'do-it: "{file}" não foi enviado porque você só tem permissão de visualização nesse caderno.',
  noticeMovedBackViewer: 'do-it: "{file}" voltou ao lugar porque você só tem permissão de visualização no caderno de destino. As edições foram enviadas.',
  noticeMovedBackViewerOnly: 'do-it: "{file}" voltou ao lugar porque você só tem permissão de visualização no caderno de destino.',
  noticeVaultRenameDiscarded: 'do-it: "{file}" foi renomeado ou movido no cofre, mas também foi alterado no do-it; a mudança do do-it foi mantida e a do cofre foi descartada.',
  noticeVaultRenameDiscardedFolder: 'do-it: "{folder}" foi renomeada ou movida no cofre, mas também foi alterada no do-it; a mudança do do-it foi mantida e a do cofre foi descartada.',
  noticeTooLong: 'do-it: "{file}" é longo demais para o do-it e não foi enviado.',
  noticeDuplicateId: 'do-it: "{file}" tinha o mesmo id de outro arquivo e virou uma nota nova.',
  noticeDepth: 'do-it: "{folder}" está em um nível profundo demais para os cadernos do do-it e foi ignorada.',
  noticeSharedFolder: 'do-it: "{folder}" está em um caderno compartilhado com você, por isso não foi criada no do-it.',
  noticeGeneralProtected: 'do-it: "{folder}" é o caderno Geral e não pode ser renomeado nem movido pelo Obsidian.',
  noticeNotOwnerRename: 'do-it: "{folder}" pertence a outra pessoa, por isso não foi renomeada no do-it.',
  noticeParentMismatch: 'do-it: não foi possível manter "{folder}" onde você a colocou; ela ficou em outro nível no do-it.',
  noticeMoveRefused: 'do-it: "{folder}" não pode ser movida para lá no do-it (caderno de outra pessoa ou nível profundo demais), por isso voltou ao lugar.',
  noticeSyncedFolderMissing: 'do-it: a pasta sincronizada "{folder}" não existe mais e não foi sincronizada. Coloque-a de volta ou mude a seleção.',
  noticeExcludedFolderMaybeMoved: 'do-it: "{folder}" tem o nome de uma pasta desmarcada por você que não existe mais; pode ser essa pasta, movida de lugar, por isso ficou desmarcada. Marque-a nas configurações do plugin para sincronizá-la.',
  noticeTrashedWhileEdited: 'do-it: "{file}" foi para a lixeira no do-it, mas tem edições locais, por isso foi mantido e não sincroniza mais.',
  noticeMassDelete: 'do-it: faltam {count} arquivos em "{folder}". Nada foi apagado no do-it; sincronize de novo quando a pasta estiver completa, ou confirme a exclusão nas configurações do plugin ou com o comando "{command}".',
  noticeMassDeleteMany: 'do-it: faltam {count} arquivos nas pastas sincronizadas. Nada foi apagado no do-it; sincronize de novo quando voltarem, ou confirme a exclusão nas configurações do plugin ou com o comando "{command}".',
  noticeFolderRetired: 'do-it: "{folder}" não é mais sincronizada, porque o caderno agora sincroniza em outra pasta. Os arquivos continuam onde estão; apague a pasta quando não precisar mais dela.',
  noticeFolderUnavailable: 'do-it: "{folder}" não pode ser usada para essa sincronização: contém os arquivos de outro caderno, ou um caderno que mudou de pasta a deixou para trás. Escolha outra pasta.',
  noticeError: 'do-it: {error}',
  errorSignInAgain: 'Entre de novo nas configurações do plugin.',
  errorOffline: 'Sem conexão. A sincronização vai tentar de novo.',
  errorServer: 'O servidor respondeu com um erro ({status}).',
  errorSignInFailed: 'Falha ao entrar. Tente de novo.',
  errorUnexpected: 'Algo deu errado. Os detalhes estão no console do desenvolvedor.',
  cmdSyncNow: 'Sincronizar agora',
  noticeSignedIn: 'do-it: conectado.',
  errorNotSignedIn: 'Entre no do-it nas configurações do plugin primeiro.',
  noticeNothingSelected: 'do-it: nada foi selecionado para sincronizar ainda.',
  noticeSyncDone: 'do-it: sincronização concluída. Baixadas: {pulled}. Enviadas: {pushed}.',
  noticeNewNotebookFailed: 'do-it: não foi possível criar o caderno "{name}".',
  settingsAccountName: 'Conta',
  settingsAccountSignedIn: 'Conectado ao do-it.',
  settingsAccountSignedOut: 'Não conectado.',
  settingsSignIn: 'Entrar',
  settingsSignOut: 'Sair',
  settingsInsecureWarning:
    'Este dispositivo não tem armazenamento seguro, então o token de login fica no arquivo de dados deste plugin, dentro do seu cofre. Se o cofre for sincronizado ou compartilhado com outras pessoas, elas passam a ter acesso à sua conta do-it. Saia da conta antes de compartilhar o cofre.',
  settingsFoldersHeading: 'Pastas do cofre',
  settingsFoldersDesc: 'Marque uma pasta para sincronizar suas notas com o do-it.',
  settingsNotebooksHeading: 'Cadernos do do-it',
  settingsNotebooksDesc: 'Marque um caderno para sincronizar suas notas em uma pasta do cofre.',
  settingsNotebooksSignedOut: 'Entre para escolher o que sincroniza.',
  settingsNotebooksLoading: 'Carregando cadernos...',
  settingsNotebooksError: 'Não foi possível carregar os cadernos: {error}',
  settingsNoFolders: 'O cofre ainda não tem pastas.',
  settingsExpand: 'Expandir {name}',
  settingsCollapse: 'Recolher {name}',
  settingsPollName: 'Verificar mudanças a cada (minutos)',
  settingsPollDesc: 'Com que frequência o do-it é consultado (de {min} a {max}). Mudanças no cofre sincronizam após alguns segundos.',
  settingsLastSync: 'Última sincronização: {time}',
  settingsLastSyncNever: 'Última sincronização: nunca',
  settingsLastError: 'Último erro: {error}',
  modalCancel: 'Cancelar',
  modalContinue: 'Continuar',
  modalConfirm: 'Confirmar',
  modalDestTitle: 'Onde fica no do-it?',
  modalDestLabel: 'Destino',
  modalDestDesc: 'As notas de "{folder}" vão sincronizar com:',
  modalDestTop: 'Todos os cadernos de nível superior (cada um vira uma subpasta)',
  modalDestNew: 'Um caderno novo',
  modalDestNewName: 'Nome do novo caderno',
  modalFolderTitle: 'Qual pasta do cofre?',
  modalFolderLabel: 'Pasta',
  modalFolderDesc: 'As notas de "{notebook}" vão sincronizar em:',
  modalFolderNew: 'Uma pasta nova',
  modalFolderNewPath: 'Caminho da nova pasta',
  modalFolderNewPlaceholder: 'Pasta/Subpasta',
  modalFolderTaken: 'Esta pasta já é sincronizada, contém os arquivos de outro caderno ou foi deixada para trás por um caderno que mudou de pasta. Escolha outra pasta.',
  modalPreviewTitle: 'Revise antes de sincronizar',
  modalPreviewRefused: 'Estes não serão sincronizados:',
  modalPreviewRefusedDepth: '{path}: está em um nível profundo demais (um caderno pode ter no máximo {max} níveis).',
  modalPreviewRefusedShared: '{path}: pertence a um caderno de outra pessoa.',
  modalPreviewRefusedLoose: '{path}: as notas do do-it precisam de um caderno, então arquivos soltos direto em uma pasta sincronizada com todos os cadernos de nível superior são ignorados.',
  noticePreviewFailed: 'do-it: não foi possível montar a prévia: {error}',
  modalPreviewDown: '{count} notas serão baixadas para o cofre.',
  modalPreviewDownOne: '1 nota será baixada para o cofre.',
  modalPreviewUp: '{count} arquivos serão enviados ao do-it.',
  modalPreviewUpOne: '1 arquivo será enviado ao do-it.',
  cmdConfirmHeldDeletes: 'Mover notas ausentes para a Lixeira do do-it',
  settingsHeldDeletes: '{count} notas cujos arquivos não estão mais no cofre não foram apagadas no do-it.',
  settingsHeldDeletesOne: '1 nota cujo arquivo não está mais no cofre não foi apagada no do-it.',
  settingsHeldDeletesConfirm: 'Mover para a Lixeira do do-it',
};

const tables: Record<Language, Record<Key, string>> = { en, 'pt-BR': ptBR };
let current: Language = 'en';

/** `pt`, `pt-BR`, `pt_br`… give PT-BR; anything else (or nothing) gives EN. */
export function languageFrom(raw: string | null | undefined): Language {
  return /^pt/i.test(raw ?? '') ? 'pt-BR' : 'en';
}

/**
 * Obsidian's UI language. A fresh install that follows the OS language stores no `language` setting, so the
 * stored value alone reads as English there; moment's locale, which Obsidian sets to its UI language, covers
 * versions without `getLanguage()`.
 */
export function languageCode(fromApi: string | null, stored: string | null, momentLocale: string): string {
  return fromApi || stored || momentLocale;
}

export function setLanguage(code: string | null | undefined): void {
  current = languageFrom(code);
}

/** `{count}` text with a singular variant (`<key>One`) for exactly 1. */
export function tCount(key: 'modalPreviewDown' | 'modalPreviewUp' | 'settingsHeldDeletes', count: number): string {
  return count === 1 ? t(`${key}One`) : t(key, { count });
}

export const currentLanguage = (): Language => current;

export function t(key: Key, params?: Record<string, string | number>): string {
  const text = tables[current][key];
  return params ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)) : text;
}
