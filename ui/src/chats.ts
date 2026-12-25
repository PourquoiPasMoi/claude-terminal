/**
 * Conversations that belong to no project. The CLI needs a working folder, so
 * they all run in one folder of the app's own, which is never shown as a
 * project.
 */
let home = "";

const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export function setChatsHome(path: string): void {
  home = path;
}

/** The folder they run in ("" when the app could not make one). */
export const chatsHome = (): string => home;

export const isChat = (cwd: string): boolean => home !== "" && keyOf(cwd) === keyOf(home);

/** What a working folder is called on screen. */
export const folderName = (cwd: string): string =>
  isChat(cwd) ? "Chat" : cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || cwd;
