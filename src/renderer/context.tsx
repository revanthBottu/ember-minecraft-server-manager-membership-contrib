import { createContext, useContext } from 'react';
import type { Bootstrap, CatalogProject, CatalogVersion, ServerRecord } from '../shared/types';
export type Page = 'home' | 'servers' | 'modpacks' | 'mods' | 'custom' | 'downloads' | 'backups' | 'settings' | 'server' | 'project';
export interface AppContextValue {
  data: Bootstrap; page: Page; refresh(): Promise<void>; navigate(page: Page): void;
  openServer(server: ServerRecord): void; openProject(project: CatalogProject): void;
  requestDelete(server: ServerRecord): void;
  create(project?: CatalogProject, version?: CatalogVersion): void;
  discoverMods(server?: ServerRecord): void; modTarget?: ServerRecord;
  discoverModpacks(mod: CatalogProject): void;
  notify(message: string, error?: boolean): void;
  run<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined>;
  confirm(title: string, message: string, destructive?: boolean): Promise<boolean>;
  prompt(title: string, label: string, initial?: string): Promise<string | null>;
  serverAction(server: ServerRecord, action: 'start' | 'stop' | 'restart' | 'kill' | 'duplicate' | 'open-folder' | 'retry'): Promise<void>;
}
export const AppContext = createContext<AppContextValue | null>(null);
export const useApp = () => useContext(AppContext)!;
