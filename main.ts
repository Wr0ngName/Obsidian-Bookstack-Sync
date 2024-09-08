import { App, Vault, Plugin, PluginSettingTab, Setting, Notice, TAbstractFile, TFile, TFolder, Modal, debounce } from 'obsidian';
import axios, { AxiosRequestConfig, AxiosPromise, AxiosResponse } from 'axios';
import FormData from 'form-data';

interface BookStackSyncSettings {
    baseUrl: string;
    apiTokenId: string;
    apiTokenSecret: string;
    syncMode: 'live' | 'manual';
    syncDirection: 'none' | 'pull' | 'push' | 'both';
    hasRunBefore: boolean;
	logLevel: 'error' | 'info' | 'debug';
	syncTargets: string[];
}

const DEFAULT_SETTINGS: BookStackSyncSettings = {
    baseUrl: '',
    apiTokenId: '',
    apiTokenSecret: '',
    syncMode: 'manual',
    syncDirection: 'none',
    hasRunBefore: false,
	logLevel: 'info',
	syncTargets: []
};

interface DataBase {
    local: LocalElement[];
    remote: RemoteElement[];
    mapping: DataMap[];
	trashed: RemoteElement[]
}

interface LocalElement{
    path: string;
    lastSynced: string;
    lastModified: string;
}

interface RemoteElement {
    type: string;
    name: string;
    id: number;
    shelfId?: number;
    bookId?: number;
    chapterId?: number;
    lastModified: string;
}

interface DataMap {
    type: string;
    id: number;
    path: string;
}

interface Tag {
    name: string;
    value: string;
}

export default class BookStackSync extends Plugin {
    settings!: BookStackSyncSettings;
    private liveSyncHandler!: (file: TAbstractFile) => void;
	public database = <DataBase>{};
	private bookstack: Bookstack;
	private syncMutex: boolean = false;
	private periodicCheck: any = null;

    async onload() {
        console.log('Loading Obsidian to BookStack plugin');
		
        await this.loadSettings();
		
        await this.loadDataStore();
		
		this.createBookstack();

        this.addCommand({
            id: 'sync-note',
            name: 'Sync Note with BookStack',
            callback: () => this.syncActiveNote(),
        });

        this.addCommand({
            id: 'batch-sync-notes',
            name: 'Batch Sync All Notes with BookStack',
            callback: () => this.syncAllContent(),
        });

        if (this.settings.syncMode === 'live') {
            this.enableLiveSync();
        }

		// Register a delete event listener
		this.registerEvent(this.app.vault.on('delete', async (fileOrFolder: TAbstractFile) => {
			await this.handleDeletion(fileOrFolder);
		}));

		// Register a delete event listener
		this.registerEvent(this.app.vault.on('rename', async (fileOrFolder: TAbstractFile, oldPath: string) => {
			await this.handleRename(fileOrFolder, oldPath);
		}));
		
        this.addSettingTab(new BookStackSyncSettingTab(this.app, this));
		
		if (!this.settings.hasRunBefore) {
			const syncDirection = await this.showFirstRunModal() as "none" | "pull" | "push" | "both";
			this.settings.syncDirection = syncDirection;
			this.settings.hasRunBefore = true;
			await this.saveSettings();
			
			this.buildDbFull(false);
		} else {
			this.buildDbFull(false);
		}
    }

    onunload() {
        console.log('Unloading Obsidian to BookStack plugin');
		this.saveDatabase();
        this.disableLiveSync();
    }
	
	private pushDbRemoteTrashedItem(item: RemoteElement): void {
		this.database.trashed.push(item);
	}
	
	private getDbRemoteTrashedItem(id: number | undefined, type: string | undefined): RemoteElement | undefined {
		if(id === undefined || type === undefined) return undefined;
		return Object.values(this.database.trashed).find((i: any) => i.type == type && i.id == id);
	}
	
	private getDbRemoteTrashedItemFromLocal(item: LocalElement): RemoteElement | undefined {
		const mapped = Object.values(this.database.mapping).find((i: any) => i.path == item.path);
		if(mapped == undefined) return undefined;
		
		return Object.values(this.database.trashed).find((i: any) => i.id == mapped.id && i.type == mapped.type);
	}
	
	private createDbRemoteItem(type: string, id: number, name: string, lastModified: string, shelfId?: number, bookId?: number, chapterId?: number): RemoteElement {
		return {type: type, id: id, name: name, lastModified: lastModified, shelfId: shelfId, bookId: bookId, chapterId: chapterId};
	}
	
	private pushDbRemoteItem(item: RemoteElement): void {
		this.database.remote.push(item);
	}
	
	private removeDbRemoteItem(item: RemoteElement): void {
		this.database.remote.splice(Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id), 1);
	}
	
	private getDbRemoteItem(id: number | undefined, type: string | undefined): RemoteElement | undefined {
		if(id === undefined || type === undefined) return undefined;
		return Object.values(this.database.remote).find((i: any) => i.type == type && i.id == id);
	}
	
	private getDbRemoteItemIdFromLocal(item: LocalElement): number | undefined {
		const mapped = Object.values(this.database.mapping).find((i: any) => i.path == item.path);
		return mapped?.id;
	}
	
	private getDbRemoteItemTypeFromLocal(item: LocalElement): string | undefined {
		const mapped = Object.values(this.database.mapping).find((i: any) => i.path == item.path);
		return mapped?.type;
	}
	
	private getDbRemoteItemFromLocal(item: LocalElement): RemoteElement | undefined {
		return this.getDbRemoteItem(this.getDbRemoteItemIdFromLocal(item), this.getDbRemoteItemTypeFromLocal(item));
	}
	
	private updateDbRemoteModifiedDate(item: RemoteElement, modificationDate: string | Date): RemoteElement | undefined {
		if (modificationDate instanceof Date) modificationDate = modificationDate.toString();
		
		this.database.remote[Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id)].lastModified = modificationDate;
		
		return Object.values(this.database.remote).find((i: any) => i.type == item.type && i.id == item.id);
	}
	
	private updateDbRemoteName(item: RemoteElement, newName: string): RemoteElement | undefined {
		this.database.remote[Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id)].name = newName;
		
		return Object.values(this.database.remote).find((i: any) => i.type == item.type && i.id == item.id);
	}
	
	private updateDbRemoteShelfId(item: RemoteElement, shelfId: number | undefined): RemoteElement | undefined {
		this.database.remote[Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id)].shelfId = shelfId;
		
		return Object.values(this.database.remote).find((i: any) => i.type == item.type && i.id == item.id);
	}
	
	private updateDbRemoteBookId(item: RemoteElement, bookId: number | undefined): RemoteElement | undefined {
		this.database.remote[Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id)].bookId = bookId;
		
		return Object.values(this.database.remote).find((i: any) => i.type == item.type && i.id == item.id);
	}
	
	private updateDbRemoteChapterId(item: RemoteElement, chapterId: number | undefined): RemoteElement | undefined {
		this.database.remote[Object.values(this.database.remote).findIndex((i: any) => i.type == item.type && i.id == item.id)].chapterId = chapterId;
		
		return Object.values(this.database.remote).find((i: any) => i.type == item.type && i.id == item.id);
	}
	
	private createDbLocalItem(path: string, lastSynced: string, lastModified: string): LocalElement {
		return {path: path, lastSynced: lastSynced, lastModified: lastModified};
	}
	
	private pushDbLocalItem(item: LocalElement): void {
		this.database.local.push(item);
	}
	
	private removeDbLocalItem(item: LocalElement): void {
		this.database.local.splice(Object.values(this.database.local).findIndex((i: any) => i.path == item.path), 1);
	}
	
	private getDbLocalItem(path: string | undefined): LocalElement | undefined {
		if(path === undefined) return undefined;
		return Object.values(this.database.local).find((i: any) => i.path == path);
	}
	
	private getDbLocalItemPathFromRemote(item: RemoteElement): string | undefined {
		const mapped = Object.values(this.database.mapping).find((i: any) => i.type == item.type && i.id == item.id);
		return mapped?.path;
	}
	
	private getDbLocalParentFromRemote(item: RemoteElement): LocalElement | undefined {
		const remoteParent = this.getDbRemoteParentFromRemote(item);
		if (remoteParent != undefined) return this.getDbLocalItemFromRemote(remoteParent);
		
		else return undefined;
	}
	
	private getDbLocalItemByPath(path: string): LocalElement | undefined {
		return Object.values(this.database.local).find((i: any) => i.path == path);
	}
	
	private getDbLocalItemFromRemote(item: RemoteElement): LocalElement | undefined {
		return this.getDbLocalItem(this.getDbLocalItemPathFromRemote(item));
	}
	
	private getDbRemoteParentFromRemote(item: RemoteElement): RemoteElement | undefined {
		if (item.type == 'page') return (item.chapterId == undefined) ? this.getDbRemoteItem(item.bookId, 'book') : this.getDbRemoteItem(item.chapterId, 'chapter');
		else if (item.type == 'chapter') return this.getDbRemoteItem(item.bookId, 'book');
		else if (item.type == 'book') return (item.shelfId != undefined) ? this.getDbRemoteItem(item.shelfId, 'bookshelf') : undefined;
		else return undefined;
	}
	
	private getDbRemoteChildrenFromRemote(item: RemoteElement): RemoteElement[] | undefined {
		if (item.type == 'bookshelf') return Object.values(this.database.remote).filter((i: any) => (i.type == 'book' || i.type == 'chapter' || i.type == 'page') && i.shelfId == item.id);
		else if (item.type == 'book') return Object.values(this.database.remote).filter((i: any) => (i.type == 'chapter' || i.type == 'page') && i.bookId == item.id);
		else if (item.type == 'chapter') return Object.values(this.database.remote).filter((i: any) => i.type == 'page' && i.chapterId == item.id);
		else return [];
	}
	
	private getDbRemoteParentFromLocal(item: LocalElement): RemoteElement | undefined {
		const parent = this.getDbLocalParentFromLocal(item);
		
		if (parent != undefined) return this.getDbRemoteItemFromLocal(parent);
		else return undefined;
	}
	
	private getDbLocalParentFromLocal(item: LocalElement): LocalElement | undefined {
		var parentPath = item.path.substring(0, item.path.lastIndexOf("/"));
		
		return this.getDbLocalItem(parentPath);
	}
	
	private getDbRemoteChildrenFromLocal(item: LocalElement): RemoteElement[] | undefined {
		const remote = this.getDbRemoteItemFromLocal(item);
		
		if (remote != undefined) return this.getDbRemoteChildrenFromRemote(remote);
		else return undefined;
	}
	
	private updateDbLocalPath(item: LocalElement, newPath: string): LocalElement | undefined {
		if(this.getDbMappingFromLocal(item) != undefined) this.updateDbMapPathFromLocal(item, newPath);
		
		this.database.local[Object.values(this.database.local).findIndex((i: any) => i.path == item.path)].path = newPath;
		
		return Object.values(this.database.local).find((i: any) => i.path == newPath);
	}
	
	private updateDbLocalSyncDate(item: LocalElement, newDate: string | Date): LocalElement | undefined {
		if (newDate instanceof Date) newDate = newDate.toString();
		
		this.database.local[Object.values(this.database.local).findIndex((i: any) => i.path == item.path)].lastSynced = newDate;
		
		return Object.values(this.database.local).find((i: any) => i.path == item.path);
	}
	
	private updateDbLocalModifiedDate(item: LocalElement, modificationDate: string | Date): LocalElement | undefined {
		if (modificationDate instanceof Date) modificationDate = modificationDate.toString();
		
		this.database.local[Object.values(this.database.local).findIndex((i: any) => i.path == item.path)].lastModified = modificationDate;
		
		return Object.values(this.database.local).find((i: any) => i.path == item.path);
	}
	
	private createDbMapItem(id: number, type: string, path: string): DataMap {
		return {id: id, type: type, path: path};
	}
	
	private pushDbMapItem(item: DataMap) {
		this.database.mapping.push(item);
	}
	
	private removeDbMappingFromLocal(item: LocalElement) {
		this.database.mapping.splice(Object.values(this.database.mapping).findIndex((i: any) => i.path == item.path), 1);		
	}
	
	private removeDbMappingFromRemote(remote: RemoteElement) {
		this.database.mapping.splice(Object.values(this.database.mapping).findIndex((i: any) => i.type == remote.type && i.id == remote.id), 1);		
	}
	
	private getDbLocalChildrenFromLocal(item: LocalElement): LocalElement[] | undefined {
		return Object.values(this.database.local).filter((i: any) => i.path.startsWith(item.path) && i.path != item.path);
	}
	
	private getDbMappingFromLocal(local: LocalElement): DataMap | undefined {
		return Object.values(this.database.mapping).find((i: any) => i.path == local.path);		
	}
	
	private getDbMappingFromRemote(remote: RemoteElement): DataMap | undefined {
		return Object.values(this.database.mapping).find((i: any) => i.type == remote.type && i.id == remote.id);		
	}
	
	private addDbFullMap(local: LocalElement, remote: RemoteElement) {
		const dbLocal = this.getDbLocalItem(local.path);
		const dbRemote = this.getDbRemoteItem(remote.id, remote.type);
		
		if(dbLocal == undefined) this.pushDbLocalItem(local);
		if(dbRemote == undefined) this.pushDbRemoteItem(remote);
		
		const dbHasMap = Object.values(this.database.mapping).some((i: any) => i.type == remote.type && i.id == remote.id && i.path == local.path);
		
		if(!dbHasMap) {
			const dbMap = this.createDbMapItem(remote.id, remote.type, local.path);
			
			this.pushDbMapItem(dbMap);
		}
	}
	
	private removeDbFullMap(local: LocalElement, remote: RemoteElement) {
		this.removeDbLocalItem(local);
		this.removeDbRemoteItem(remote);
		this.removeDbMappingFromLocal(local);
	}
	
	private removeDbFullMapFromLocal(local: LocalElement) {
		this.removeDbLocalItem(local);
		
		const remote = this.getDbRemoteItemFromLocal(local);
		if (remote != undefined) this.removeDbRemoteItem(remote);
		
		this.removeDbMappingFromLocal(local);
	}
	
	private removeDbFullMapFromRemote(remote: RemoteElement) {
		this.removeDbRemoteItem(remote);
		
		const local = this.getDbLocalItemFromRemote(remote);
		if (local != undefined) this.removeDbLocalItem(local);
		
		this.removeDbMappingFromRemote(remote);
	}
	
	private updateDbMapPathFromLocal(local: LocalElement, newPath: string): DataMap | undefined {
		this.database.mapping[Object.values(this.database.mapping).findIndex((i: any) => i.path == local.path)].path = newPath;
		return this.database.mapping[Object.values(this.database.mapping).findIndex((i: any) => i.path == newPath)];
	}
	
	private updateDbMapPathFromRemote(remote: RemoteElement, newPath: string): DataMap | undefined {
		this.database.mapping[Object.values(this.database.mapping).findIndex((i: any) => i.type == remote.type && i.id == remote.id)].path = newPath;
		return this.database.mapping[Object.values(this.database.mapping).findIndex((i: any) => i.type == remote.type && i.id == remote.id)];
	}
	
	async reconciliateRemoteWithShelves() {
		for (const r of this.database.remote) {
			this.updateDbRemoteShelfId(r, undefined);
		}
		
		const shelves = Object.values(this.database.remote).filter((i: any) => i.type == 'bookshelf')
		for (const s of shelves) {
			try {
				const content = await this.bookstack.getShelfById(s.id);
				
				for (const b of content.books) {
					const itemsOfInterest = Object.values(this.database.remote).filter((i: any) => i.bookId == b.id || (i.type == 'book' && i.id == b.id));
					for (const i of itemsOfInterest) {
						this.updateDbRemoteShelfId(i, s.id);
					}
				}
			} catch (error) {
				console.error('Error getting shelf details:', error);
				throw error;
			}
		}
	}
	
	private projectItemPathFromRemote(remote: RemoteElement): string {
		var retVal = '';
		
		const remoteShelf = this.getDbRemoteItem(remote.shelfId, 'bookshelf');
		if (remote.shelfId != null && remote.shelfId != undefined && remoteShelf != undefined)
			retVal = retVal + '/' + this.sanitizeName(remoteShelf.name);
		
		const remoteBook = this.getDbRemoteItem(remote.bookId, 'book');
		if (remote.bookId != null && remote.bookId != undefined && remoteBook != undefined)
			retVal = retVal + '/' + this.sanitizeName(remoteBook.name);
		
		const remoteChapter = this.getDbRemoteItem(remote.chapterId, 'chapter');
		if (remote.chapterId != null && remote.chapterId != undefined && remoteChapter != undefined)
			retVal = retVal + '/' + this.sanitizeName(remoteChapter.name);
		
		retVal = retVal + '/' + this.sanitizeName(remote.name);
		
		if (remote.type == 'page') retVal = retVal + '.md';
		
		if (retVal.startsWith('/')) retVal = retVal.substring(1);
		
		if (retVal.indexOf('undefined') >= 0) {console.error(remote);console.error(retVal);}

		return retVal;
	}

	async loadDataStore(): Promise<void> {
		const dataFile = `${this.manifest.dir}/bookstack-sync.json`;

		try {
			const data = await this.app.vault.adapter.read(dataFile);
			this.database = JSON.parse(data) as DataBase;
		} catch (e) {
			console.log("No existing data found, starting fresh.");
			this.database = {
				local: [],
				trashed: [],
				remote: [],
				mapping: [],
			};
		}
	}

	private saveDatabase(): void {
		const dataFile = `${this.manifest.dir}/bookstack-sync.json`;
		const jsonData = JSON.stringify(this.database, null, 2);
		this.app.vault.adapter.write(dataFile, jsonData);
	}

    async enableLiveSync(): Promise<void> {
		this.liveSyncHandler = debounce(async (abstractFile: TAbstractFile) => {
		
			if(!this.checkIfInSyncTarget(abstractFile.path)) return;
			
			await this.buildDbFull(false);
			
			while(this.syncMutex) await this.delay(this.getRandomInt(250));
			
			this.syncMutex = true;
			
			console.info('File modified: ' + abstractFile.name);
			
			try {
				if (abstractFile instanceof TFile) {
					const file: TFile = abstractFile as TFile;
					await this.syncFile(file);
				} else {
					const folder: TFolder = abstractFile as TFolder;
					await this.syncFolder(folder);
				}
			} catch (error) {
				console.error('Error:', error);
				new Notice('Error, check logs.');
			}
			
			this.syncMutex = false;
		}, 5000, true);
		
		this.scheduleRemotePull();

		this.registerEvent(this.app.vault.on('modify', this.liveSyncHandler));
	}
	
	private async periodicRemotePull() {
			
		this.buildDbFull(false);
		
		if(this.settings.syncDirection == 'pull' || this.settings.syncDirection == 'both') {
			
			while(this.syncMutex) await this.delay(this.getRandomInt(250));
			
			this.syncMutex = true;
			
			console.log('Periodic pull...');
			
			try {
				for (var r of this.database.remote) {
					if(r.type == 'bookshelf' && !this.checkIfInSyncTarget(r.name)) continue;
					else if (r.type != 'bookshelf' && r.shelfId != undefined && !this.checkIfInSyncTarget(this.getDbRemoteItem(r.shelfId, 'bookshelf')?.name)) continue;
					await this.syncRemoteItem(r.type, r.id);
				}
			} catch (error) {
				console.error('Error:', error);
				new Notice('Error, check logs.');
			}
			
			this.syncMutex = false;
		}

		  // Again
		this.scheduleRemotePull();
	}
	
	async scheduleRemotePull(): Promise<void> {
		
		this.periodicCheck = await setTimeout(async () => await this.periodicRemotePull(), 60000);
		
	}

    disableLiveSync(): void {
        if (this.liveSyncHandler) {
            this.app.vault.off('modify', this.liveSyncHandler);
        }
		
        if (this.periodicCheck) {
            this.periodicCheck = null;
        }
    }
	
	async handleRename(fileOrFolder: TAbstractFile, oldPath: string): Promise<void> {
		while(this.syncMutex) await this.delay(this.getRandomInt(250));
			
		this.syncMutex = true;
		
		var newName = (fileOrFolder instanceof TFile) ? fileOrFolder.basename : fileOrFolder.name;
		var newPath = fileOrFolder.path;
		
		const local = this.getDbLocalItem(oldPath);
		
		if (local == undefined || !this.checkIfInSyncTarget(fileOrFolder.path)) return;
		
		const remote = this.getDbRemoteItemFromLocal(local);
		
		// local db update && db mapping update
		this.updateDbLocalPath(local, newPath);
		
		this.updateDbLocalModifiedDate(local, new Date(Date.now()));
		
		if (fileOrFolder instanceof TFolder) {
			// change path for all children
			const children = this.getDbLocalChildrenFromLocal(local);
			
			if (children != undefined) {
				for (const i of children) {
					// local db update && db mapping update
					this.updateDbLocalPath(i, i.path.replace(oldPath, newPath));
				}
			}
		}
		
		// bookstack reflect changes if sync dir compatible
		if(remote !== undefined && this.settings.syncDirection != 'pull' && this.settings.syncDirection != 'none'){
			try {
				const p1 = this.getDbLocalParentFromRemote(remote);
				const p2 = this.getDbLocalParentFromLocal(local);
				
				if (p1 != undefined && p2 != undefined && p1.path != p2.path) { // move page into chapter ...?
					
					const p1_r = this.getDbRemoteItemFromLocal(p1); // og
					const p2_r = this.getDbRemoteItemFromLocal(p2); // new
					
					if (p2_r?.type == 'bookshelf' && p2_r?.type != p1_r?.type) {
						if (remote.shelfId != undefined) this.bookstack.removeBookToShelf(remote.shelfId, remote.id);
						remote.shelfId = p2_r.id;
						this.bookstack.addBookToShelf(remote.shelfId, remote.id);
					}
					else if (p2_r?.type == 'book' && p2_r?.type != p1_r?.type) {
						remote.bookId = p2_r.id;
						remote.chapterId = undefined;
					}
					else if (p2_r?.type == 'chapter' && p2_r?.type != p1_r?.type) remote.chapterId = p2_r.id;
				}
				
				if (remote.type == 'bookshelf') await this.bookstack.updateShelf(remote.id, newName);
				if (remote.type == 'book') await this.bookstack.updateBook(remote.id, newName);
				if (remote.type == 'chapter') await this.bookstack.updateChapter(remote.bookId, remote.id, newName);
				if (remote.type == 'page') await this.bookstack.updatePage(remote.bookId, remote.chapterId, remote.id, newName, undefined, undefined);
				else return;
			
				this.updateDbRemoteName(remote, newName);
				this.updateDbRemoteModifiedDate(remote, new Date(Date.now()));
				
				this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000));
				
				new Notice(`Updated ${remote.type} '${remote.name}' on bookstack.`);
			} catch (error) {
				console.error('Error updating ' + remote.type + ':', error);
				throw error;
			}
		}
		
		this.syncMutex = false;
	}
	
	async handleDeletion(fileOrFolder: TAbstractFile, ignoreOrphans: boolean = false): Promise<void> {
		while(this.syncMutex && !ignoreOrphans) await this.delay(this.getRandomInt(250));
			
		this.syncMutex = true;
		
		if (fileOrFolder instanceof TFile && this.checkIfInSyncTarget(fileOrFolder.path)) {
			await this.handleFileDeletion(fileOrFolder, ignoreOrphans);
		} else if (fileOrFolder instanceof TFolder && this.checkIfInSyncTarget(fileOrFolder.path)) {
			await this.handleFolderDeletion(fileOrFolder, ignoreOrphans);
		}
		
		if (!ignoreOrphans) this.syncMutex = false;
	}

	async handleFileDeletion(file: TFile, ignoreOrphans: boolean): Promise<void> {
		
		const item = this.getDbLocalItem(file.path);
		
		if(item !== undefined) {
		
			const remote = this.getDbRemoteItemFromLocal(item);
		
			this.removeDbFullMapFromLocal(item);
			
			this.removeDbLocalItem(item);
			
			if(remote !== undefined && this.settings.syncDirection != 'pull' && this.settings.syncDirection != 'none'){
				try {
					if (!ignoreOrphans) await this.bookstack.deletePage(remote.id);
				
					this.removeDbRemoteItem(remote);
					
					new Notice(`Deleted page '${file.basename}' from bookstack.`);
				} catch (error) {
					console.error('Error deleting page:', error);
					throw error;
				}
			}
		}
	}
	
	sortTypes(one: LocalElement, two: LocalElement): number {
		var verdict = 0;
		
		verdict = (4 - one.path.split('/').length) - (4 - two.path.split('/').length);
		
		return verdict;
	}
	
	async handleFolderDeletion(folder: TFolder, ignoreOrphans: boolean): Promise<void> {
		const item = this.getDbLocalItem(folder.path);
		
		if(!item) return;
		
		if(!ignoreOrphans) {
		
			const orphans = this.getDbLocalChildrenFromLocal(item);
			
			if (orphans != undefined) {
				orphans.sort(this.sortTypes);
				
				for (const o of orphans) {
					await this.handleDeletion((folder as TAbstractFile), true);
				}
			}
		}
		
		const remote = this.getDbRemoteItemFromLocal(item);
		
		this.removeDbFullMapFromLocal(item);
		
		this.removeDbLocalItem(item);
		
		if(remote !== undefined && this.settings.syncDirection != 'pull' && this.settings.syncDirection != 'none'){
			try {
				if(remote.type == 'chapter' && ignoreOrphans == false) await this.bookstack.deleteChapter(remote.id);
				else if(remote.type == 'book') await this.bookstack.deleteBook(remote.id);
				else if(remote.type == 'bookshelf') await this.bookstack.deleteShelf(remote.id);
				
				this.removeDbRemoteItem(remote);
				new Notice(`Deleted ${remote.type} '${folder.name}' from this bookstack.`);
			} catch (error) {
				console.error('Error deleting '+ remote.type +':', error);
				throw error;
			}
		}
	}

    async showFirstRunModal(): Promise<string> {
        return new Promise((resolve) => {
            const modal = new InitialSyncModal(this.app, resolve);
            modal.open();
        });
    }

    async showSyncDirectionModal(): Promise<string> {
        return new Promise((resolve) => {
            const modal = new SyncDirectionModal(this.app, resolve);
            modal.open();
        });
    }

    async showConflictResolutionModal(object: string): Promise<string> {
        return new Promise((resolve) => {
            const modal = new ConflictResolutionModal(this.app, resolve, object);
            modal.open();
        });
    }

	async syncActiveNote(): Promise<void> {
		
		await this.buildDbFull(false);
		
		const activeFile = this.app.workspace.getActiveFile();
		
		await this.syncFile(activeFile);
		
	}
	
	private getRandomInt(max: number): number {
		var t = Math.floor(Math.random() * max);
		return (t > 0) ? t : 1;
	}
	
	checkIfInSyncTarget(path: string | undefined): boolean {
		if (path != undefined) {
			path = this.sanitizeName(path);
			for(const t of this.settings.syncTargets) {
				if(path.indexOf('/') == -1 && t == path) return true;
				else if(path.indexOf('/') > -1 && path.startsWith(t + '/')) return true;
			}
		}
		return false;
	}
	
	async delay(ms: number): Promise<void> {
		return new Promise( resolve => setTimeout(resolve, ms) );
	}

	async syncAllContent(): Promise<void> {
		
		await this.buildDbFull(false);
			
		while(this.syncMutex) await this.delay(this.getRandomInt(250));
			
		this.syncMutex = true;
		
		if (this.settings.syncDirection == 'pull') {
			for (var r of this.database.remote) {
				await this.syncRemoteItem(r.type, r.id);
			}
		} else if (this.settings.syncDirection == 'push') {
			const all = this.app.vault.getAllLoadedFiles();
			for (var a of all) {
				if(a.path == '/' || !this.checkIfInSyncTarget(a.path)) continue;
				
				if (a instanceof TFile) await this.syncFile(a as TFile);
				else await this.syncFolder(a as TFolder);
			}
		} else if (this.settings.syncDirection == 'both') {
		
			for (var r of this.database.remote) {
				const e = await this.syncRemoteItem(r.type, r.id);
				const l = this.getDbLocalItemFromRemote(r);
			}
		
			this.syncMutex = false;
			
			await this.buildDbFull(false);
				
			while(this.syncMutex) await this.delay(this.getRandomInt(25));
				
			this.syncMutex = true;
			
			const all = this.app.vault.getAllLoadedFiles();
			for (var a of all) {
				if(a.path == '/' || !this.checkIfInSyncTarget(a.path)) continue;
				
				if (a instanceof TFile) await this.syncFile(a as TFile);
				else await this.syncFolder(a as TFolder);
			}
		}
		
		this.syncMutex = false;
		
		return;
	}

	async buildDbRemote(): Promise<void> {
		var shelves = [];
		var books = [];
		var chapters = [];
		var pages = [];
		var trashed = [];
		
		var to_trashed: RemoteElement[] = [];
		
		try {
			shelves = await this.bookstack.listShelves();
			books = await this.bookstack.listBooks();
			chapters = await this.bookstack.listChapters();
			pages = await this.bookstack.listPages();
			trashed = await this.bookstack.listTrashed();
		} catch (error) {
			console.error('Error listing all content:', error);
			return;
		}
		
		for (const i of shelves) {
			const n = this.createDbRemoteItem('bookshelf', i.id, i.name, (new Date(i.updated_at)).toString(), undefined, undefined, undefined);
			const item = this.getDbRemoteItem(i.id, 'bookshelf');
			if(item == undefined) this.pushDbRemoteItem(n);
			else this.updateDbRemoteModifiedDate(item, (new Date(i.updated_at)).toString());
		}
		
		for (const i of books) {
			const n = this.createDbRemoteItem('book', i.id, i.name, (new Date(i.updated_at)).toString(), undefined, undefined, undefined);
			const item = this.getDbRemoteItem(i.id, 'book');
			if(item == undefined) this.pushDbRemoteItem(n);
			else this.updateDbRemoteModifiedDate(item, (new Date(i.updated_at)).toString());
		}
		
		for (const i of chapters) {
			const n = this.createDbRemoteItem('chapter', i.id, i.name, (new Date(i.updated_at)).toString(), undefined, i.book_id, undefined);
			const item = this.getDbRemoteItem(i.id, 'chapter');
			if(item == undefined) this.pushDbRemoteItem(n);
			else this.updateDbRemoteModifiedDate(item, (new Date(i.updated_at)).toString());
		}
		
		for (const i of pages) {
			const chapter = (i.chapter_id != undefined && i.chapter_id != 0) ? i.chapter_id : undefined ;
			const n = this.createDbRemoteItem('page', i.id, i.name, (new Date(i.updated_at)).toString(), undefined, i.book_id, chapter);
			const item = this.getDbRemoteItem(i.id, 'page');
			if(item == undefined) this.pushDbRemoteItem(n);
			else this.updateDbRemoteModifiedDate(item, (new Date(i.updated_at)).toString());
		}
		
		await this.reconciliateRemoteWithShelves();
		
		for (const i of trashed) {
			const n = this.createDbRemoteItem(i.deletable_type, i.deletable.id, 'trashed', (new Date(i.created_at)).toString(), undefined, undefined, undefined);
			const item = this.getDbRemoteTrashedItem(i.deletable.id, i.deletable_type);
			if(item == undefined) this.pushDbRemoteTrashedItem(n);
			
			if (i.deletable_type == 'chapter') {
				to_trashed = to_trashed.concat( Object.values(this.database.remote).filter((j: any) => j.chapterId == i.deletable.id) );
				this.database.remote = Object.values(this.database.remote).filter((j: any) => j.chapterId != i.deletable.id);
			}
			
			if (i.deletable_type == 'book') {
				to_trashed = to_trashed.concat( Object.values(this.database.remote).filter((j: any) => j.bookId == i.deletable.id) );
				this.database.remote = Object.values(this.database.remote).filter((j: any) => j.bookId != i.deletable.id);
			}
			
			if (i.deletable_type == 'bookshelf') {
				to_trashed = to_trashed.concat( Object.values(this.database.remote).filter((j: any) => j.shelfId == i.deletable.id) );
				this.database.remote = Object.values(this.database.remote).filter((j: any) => j.shelfId != i.deletable.id);
			}
		}
		
		trashed = trashed.concat(to_trashed);
		
		return;
	}

	private async buildDbLocal() {
		
		const all = this.app.vault.getAllLoadedFiles();
		
		for (const i of all) {
			if(i.path == '/' || !this.checkIfInSyncTarget(i.path)) continue;
			const stats = await this.app.vault.adapter.stat(i.path);
			const n = this.createDbLocalItem(i.path, new Date(Date.now() + 1000).toString(), new Date((stats == null) ? new Date(Date.now()) : stats.mtime ).toString());
			const item = this.getDbLocalItem(i.path);
			if(item == undefined) this.pushDbLocalItem(n);
			else if (stats != null && i instanceof TFile) this.updateDbLocalModifiedDate(item, new Date(stats.mtime).toString());
		}
	}

	private async buildMapAuto() {
		
		for (const r of this.database.remote) {
			const l = Object.values(this.database.local).find(local => this.projectItemPathFromRemote(r) == local.path);
			
			if (l != undefined) {
				const n = this.createDbMapItem(r.id, r.type, l.path);
				if(this.getDbMappingFromLocal(l) == undefined && this.getDbMappingFromRemote(r) == undefined) this.pushDbMapItem(n);
			}
		}
		
		for (const l of this.database.local) {
			///// l has no path because undefined !
			if (l == undefined) continue;
			
			const r = Object.values(this.database.remote).find(remote => this.projectItemPathFromRemote(remote) == l.path);
			if (r != undefined) {
				const n = this.createDbMapItem(r.id, r.type, l.path);
				if(this.getDbMappingFromLocal(l) == undefined && this.getDbMappingFromRemote(r) == undefined) this.pushDbMapItem(n);
			}
		}
	}
	
	private clearDbRemote() {
		
		this.database.remote = [];
		this.database.trashed = [];
	}
	
	async buildDbFull(purge: boolean = true): Promise<void> {
		
		while(this.syncMutex) await this.delay(this.getRandomInt(250));
		
		this.syncMutex = true;
		
		if(purge == true) this.database = { local: [], remote: [], mapping: [], trashed: [] };
		else this.clearDbRemote();
		
		await this.buildDbRemote();
		
		await this.buildDbLocal();
		
		await this.buildMapAuto();
		
		this.syncMutex = false;
		
		console.log(this.database);
		
		return;
	}
	
	// Return values:
	//	-1 if error ; 
	//	 0 if nothing ; 
	//	 1 if uploaded ; 
	//	 2 if downloaded ;
	async syncFile(targetFile: TFile | null): Promise<number> {
	
		var retVal = 0;
		
		console.debug('  syncFile');

		// If the direction is 'none', return early and do nothing
		if (this.settings.syncDirection == 'none' || this.settings.syncDirection == 'pull') {
			return 0;
		}

		if (!targetFile) {
			new Notice('No file selected.');
			retVal = 0;
		} else {
		
			//new Notice(`Syncing ${targetFile.name} ...`);
			
			console.info(`Sync single file: '${targetFile.name}'...`);
			
			var local = this.getDbLocalItem(targetFile.path);
			console.debug(local);
			
			if(local == undefined) {
				
				console.debug('local is undefined');
				
				const offsetDate = new Date(Date.now() + 1000);
				local = this.createDbLocalItem(targetFile.path, offsetDate.toString(), new Date(targetFile.stat.mtime).toString());
				console.debug(local);
				
				this.pushDbLocalItem(local);
				
			}
			
			var remote = this.getDbRemoteItemFromLocal(local);
			console.debug(remote);
				
			if(remote == undefined) {  // Never synced before
				console.debug('remote is undefined');
				
				var parent = this.getDbRemoteParentFromLocal(local);
				console.debug(parent);
				
				if (parent == undefined && (targetFile.parent != null || targetFile.parent != '/')) {
					console.debug('parent is undefined');
					
					// search for item on remote based on parent... otherwise create it and continue
					await this.syncFolder(targetFile.parent);
					
					parent = this.getDbRemoteParentFromLocal(local);
					console.debug(parent);
				}
				
				if ((parent == undefined && (targetFile.parent == null || targetFile.parent.path == '/')) || (parent != undefined && parent.type == 'bookshelf')) {
					console.debug('parent is undefined (2)');
					
					new Notice('A page in BookStack must at least belong to a book. Cancelling sync for this file.');
					console.warn('A page in BookStack must belong to a book or chapter. Cancelling sync for this file.');
					
					retVal = 0;
					
				}
				
				if (parent != undefined) {  // push to bookstack if direction is compatible
					console.debug('parent is not undefined');
				
					if (this.settings.syncDirection == 'push' || this.settings.syncDirection == 'both') {
					
						var content = await this.app.vault.read(targetFile);
						const tags = this.extractTags(content);
						
						if (content == '') content = ' ';
						
						try {
							const newPage = await this.bookstack.createPage(parent.id, (parent.type == 'chapter' ? parent.id : null), targetFile.basename, this.cleanTagsFromContent(content), tags);
							
							remote = this.createDbRemoteItem('page', newPage.id, newPage.name, (new Date(newPage.updated_at)).toString(), parent.shelfId, parent.bookId, (parent.type == 'chapter' ? parent.id : undefined));
							
							this.addDbFullMap(local, remote);
							
							retVal = 1;
						} catch (error) {
							console.error('Error creating new page ', error);
							new Notice('Error, please check logs.');
							retVal = -1;
						}
						
					} else {
					
						console.warn('The file does not exist on remote, but the direction is not compatible for a sync. Cancelling operation.');
						
						retVal = 0;
						
					}
				} else {
				
					new Notice('An error occured, check logs for details.');
					console.error('Error getting parent for file. Cancelling sync.');
					
					retVal = -1;
					
				}
			}
			
			if (remote != undefined) {  // if remote file already exists
				console.debug('remote is not undefined');
			
				if (this.settings.syncDirection == 'push') {
					// check dates, resolve conflict if needed, push updated content if needed
					
					const stats = await this.app.vault.adapter.stat(local.path);
					
					if (stats != null && this.compareSyncDates(stats.mtime, local.lastSynced)) {
					
						if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(targetFile.path);
							if (resolution != 'obsidian') retVal = 0;
							
						}
						
						retVal = await this.pushLocalContent(remote);
					}
					
				} else if (this.settings.syncDirection == 'both') {
					// check dates, resolve conflict if needed, push updated content if needed
					
					const stats = await this.app.vault.adapter.stat(local.path);
					
					if (stats != null && this.compareSyncDates(stats.mtime, local.lastSynced)) {
						
						if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(targetFile.path);
							
							if (resolution == 'bookstack') {
								try {
									const content = await this.bookstack.getPageMarkdownById(remote.id);
									const remotePage = await this.bookstack.getPageById(remote.id);
									
									const remotePageSanitizedName = this.sanitizeName(remotePage.name);
									
									if(remotePageSanitizedName != targetFile.basename) {
										console.log('Name changed on remote...');
										const oldFileName = `/${targetFile.basename}\.md`;
										const newFileName = `/${remotePageSanitizedName}\.md`;
										const newPath = (targetFile.path).replace(new RegExp(oldFileName + '$'), newFileName);
										await this.app.vault.adapter.rename(targetFile.path, newPath);
										local = this.updateDbLocalPath(local, newPath);
										this.updateDbRemoteModifiedDate(remote, new Date(remotePage.updated_at));
										
									}
									
									if(local == undefined) retVal = -1;
									else {
										
										const tags = this.extractTags(content);
										
										await this.app.vault.adapter.write(local.path, this.injectTags(content, tags));
										this.updateDbLocalModifiedDate(local, new Date(targetFile.stat.mtime));
										this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000));
										
										retVal =  2;
									
									}
								} catch (error) {
									console.error('Error getting page details:', error);
									new Notice('Error, please check logs.');
									retVal = -1;
								}
								
							} else if (resolution == 'obsidian') {
								
								retVal = await this.pushLocalContent(remote);
								
							} else retVal =  0;
							
						}
						
					} else if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						try {
							const content = await this.bookstack.getPageMarkdownById(remote.id);
							const remotePage = await this.bookstack.getPageById(remote.id);
							const remotePageSanitizedName = this.sanitizeName(remotePage.name);
							
						
							if(remotePageSanitizedName != targetFile.basename) {
								console.log('Name changed on remote...');
								const oldFileName = `/${targetFile.basename}\.md`;
								const newFileName = `/${remotePageSanitizedName}\.md`;
								const newPath = (targetFile.path).replace(new RegExp(oldFileName + '$'), newFileName);
								await this.app.vault.adapter.rename(targetFile.path, newPath);
								this.updateDbLocalModifiedDate(local, new Date(targetFile.stat.mtime));
								local = this.updateDbLocalPath(local, newPath);
								this.updateDbRemoteModifiedDate(remote, new Date(remotePage.updated_at));
							}
							
							if(local == undefined) retVal = -1;
							else {
								const tags = this.extractTags(content);
								await this.app.vault.adapter.write(local.path, this.injectTags(content, tags));
								this.updateDbLocalModifiedDate(local, new Date(targetFile.stat.mtime));
								this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000));
								retVal =  2;
							
							}
						} catch (error) {
							console.error('Error getting page details:', error);
							new Notice('Error, please check logs.');
							retVal = -1;
						}
						
					} else if (stats == null) {
							
						retVal = await this.pullRemoteContent(local);
						
					}
				}
			} else {
			
				new Notice('An error occured, check logs for details.');
				console.error('Error getting or creating remote file. Cancelling sync.');
				
				retVal = -1;
				
			}

			if (retVal > 0) new Notice(`Note '${targetFile.basename}' has been synced.`);
				
		}
		
		this.saveDatabase();
		
		console.debug('  /syncFile');
		
		return retVal;
	}
	
	// Return values:
	//	-1 if error ; 
	//	 0 if nothing ; 
	//	 1 if uploaded ; 
	//	 2 if downloaded ; 
	async syncFolder(targetFolder: TFolder | null): Promise<number> {
	
		var retVal = 0;
		
		console.debug('  syncFolder');

		// If the direction is 'none', return early and do nothing
		if (this.settings.syncDirection == 'none' || this.settings.syncDirection == 'pull') {
			retVal = 0;
		} else if (!targetFolder) {
			new Notice('No folder specified.');
			retVal = 0;
		} else {
		
			//new Notice(`Syncing ${targetFolder.name} ...`);
			
			console.info(`    Sync single folder: '${targetFolder.name}'...`);
			
			var local = this.getDbLocalItem(targetFolder.path);
			
			if(local == undefined) {
				console.debug('local is undefined. creating it.');
				local = this.createDbLocalItem(targetFolder.path, (new Date(Date.now() + 1000)).toString(), (new Date(Date.now())).toString());
				console.debug(local);
				this.pushDbLocalItem(local);
				
			}
			
			var remote = this.getDbRemoteItemFromLocal(local);
			console.debug(remote);
				
			if(remote == undefined) {  // Never synced before
				
				console.debug('remote is undefined');
				var parent = this.getDbRemoteParentFromLocal(local);
				console.debug(parent);
				
				if (parent == undefined && (targetFolder.parent != null && targetFolder.parent.path != '/')) {
					console.debug('parent is undefined');
					
					// search for item on remote based on parent... otherwise create it and continue
					await this.syncFolder(targetFolder.parent);
					
					parent = this.getDbRemoteParentFromLocal(local);
					console.debug(parent);
				}
				
				if (parent == undefined && (targetFolder.parent == null || targetFolder.parent?.path == '/')) {
					console.debug('parent is undefined (2)');
			
					var trash = this.getDbRemoteTrashedItemFromLocal(local);
					console.debug(trash);
					
					if (trash != undefined) {
						console.debug('trash exists');
					
						var localTrash = this.getDbLocalItemFromRemote(trash);
						console.debug(localTrash);
						
						// deleted from remote
						if (this.settings.syncDirection == 'both') {
							
							if (localTrash != undefined && this.compareSyncDates(trash.lastModified, localTrash.lastSynced)) {
							
								if (!this.compareSyncDates(localTrash.lastModified, localTrash.lastSynced)) {
									// trash localTrash file or folder and remove entry from map & remote DB
									const lFile = this.app.vault.getAbstractFileByPath(localTrash.path);
									
									if(lFile != null) await this.app.vault.trash(lFile, false);
				
									this.removeDbFullMapFromLocal(localTrash);
								
									this.removeDbLocalItem(localTrash);
									
									this.removeDbRemoteItem(trash);
									
									new Notice('Item "'+localTrash.path+'" has been deleted.');
									
									console.info('Item "'+localTrash.path+'" has been deleted on local.');
									
									return 2;
									
								} else {
									
									// conflict
							
									const resolution = await this.showConflictResolutionModal(localTrash.path);
									
									if (resolution == 'bookstack') {
								
										return await this.pullRemoteContent(localTrash);
										
									} else if (resolution == 'obsidian') {
										
										return await this.pushLocalContent(trash);
										
									} else
										return 0;
								}
							}
						}
						
						return 0;
					}
					
					// top shelf non-existing, no recursivity, pushing to remote
					try {
						const newShelf = await this.bookstack.createShelf(targetFolder.name);
					
						const shelf = this.createDbRemoteItem('bookshelf', newShelf.id, newShelf.name, (new Date(newShelf.updated_at)).toString(), undefined, undefined, undefined);
						console.debug(shelf);
						
						this.addDbFullMap(local, shelf);
						
						retVal = 1;
					} catch (error) {
						console.error('Error creating shelf:', error);
						new Notice('Error, please check logs.');
						retVal = -1;
					}
					
				} else {
				
					if (parent == undefined && (targetFolder.parent == null || targetFolder.parent?.path == '/')) {
					
						new Notice('Error getting shelf. Cancelling sync for this folder.');
						console.error('The shelf could not be found nor created. Cancelling sync.');
						
						retVal = -1;
						
					}
					
					if (parent != undefined) {  // push to bookstack if direction is compatible
					
						if (this.settings.syncDirection == 'push' || this.settings.syncDirection == 'both') {
							
							var newType = 'book';
							var newPart;
							var bookRef = undefined;
							
							if (parent.type == 'book') {
							
								newType = 'chapter';
								bookRef = parent.id;
								try {
									newPart = await this.bookstack.createChapter(targetFolder.name, parent.id);
								} catch (error) {
									console.error('Error creating chapter:', error);
									new Notice('Error, please check logs.');
									retVal = -1;
								}
							} else {
								try {
									newPart = await this.bookstack.createBook(targetFolder.name, parent.id);
								} catch (error) {
									console.error('Error creating new book:', error);
									new Notice('Error, please check logs.');
									retVal = -1;
								}
							}
							
							const shelfId = parent.type != 'bookshelf' ? parent.shelfId : parent.id;
							
							remote = this.createDbRemoteItem(newType, newPart.id, newPart.name, (new Date(newPart.updated_at)).toString(), shelfId, bookRef, undefined);
							
							this.addDbFullMap(local, remote);
							
							retVal = 1;
							
						} else {
						
							console.warn('The folder does not exist on remote, but the direction is not compatible for a sync. Cancelling operation.');
							
							retVal = 0;
							
						}
						
					} else {
					
						new Notice('An error occured, check logs for details.');
						console.error('Error getting or creating parent for folder. Cancelling sync.');
						
						retVal = -1;
						
					}
				}
			}
			
			if (remote != undefined) {  // if remote file already exists
				if (this.settings.syncDirection == 'push') {
					// check dates, resolve conflict if needed, push updated content if needed
					
					if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
					
						if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(targetFolder.path);
							
							if (resolution != 'obsidian')
								retVal = 0;
							else {
								console.debug('pushing local content (d)');
								retVal = await this.pushLocalContent(remote);
							}
							
						} else {
							console.debug('pushing local content (c)');
							retVal = await this.pushLocalContent(remote);
						}
					}
				} else if (this.settings.syncDirection == 'both') {
					// check dates, resolve conflict if needed, push updated content if needed
					
					if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
						
						if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(targetFolder.path);
							
							if (resolution == 'bookstack') {
								
								var remoteItem;
								
								try {
									if (remote.type == 'bookshelf') remoteItem = await this.bookstack.getShelfById(remote.id);
									else if (remote.type == 'book') remoteItem = await this.bookstack.getBookById(remote.id);
									else if (remote.type == 'chapter') remoteItem = await this.bookstack.getChapterById(remote.id);
								
									if (remoteItem == undefined) {
										new Notice('Error when fetching item. Operation cancelled.');
										console.error('Could not fetch the remote resource.');
										retVal = -1;
									} else {
									
										const remoteItemSanitizedName = this.sanitizeName(remoteItem.name);
										
										if(remoteItemSanitizedName != targetFolder.name) {
											const oldFolderName = `/${targetFolder.name}`;
											const newFolderName = `/${remoteItemSanitizedName}`;
											const newPath = (targetFolder.path).replace(new RegExp(oldFolderName + '$'), newFolderName);
											await this.app.vault.adapter.rename(targetFolder.path, newPath);
											local = this.updateDbLocalPath(local, newPath);
											if(local != undefined) {
												const stats = await this.app.vault.adapter.stat(local.path);
												this.updateDbRemoteModifiedDate(remote, new Date(remoteItem.updated_at));
												this.updateDbLocalModifiedDate(local, new Date((stats != null ? stats.mtime : Date.now())).toString());
												this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000).toString());
											}
										}
									}
								} catch (error) {
									console.error('Error getting '+ remote.type +' details:', error);
									new Notice('Error, please check logs.');
									retVal = -1;
								}
								
							} else if (resolution == 'obsidian') {
								console.debug('pushing local content (b)');
								retVal = await this.pushLocalContent(remote);
								
							} else retVal = 0;
							
						}
					}
				}

				if (retVal > 0) new Notice(`Note '${targetFolder.name}' has been synced.`);
				
			} else if (parent != undefined) {
				new Notice('An error occured, check logs for details.');
				console.error('Error getting remote folder. Cancelling sync.');
				
				retVal = -1;
			}
		}
		
		this.saveDatabase();
		
		console.debug('  /syncFolder');
		
		return retVal;
	}
	
	// Return values:
	//	-1 if error ; 
	//	 0 if nothing ; 
	//	 1 if uploaded ; 
	//	 2 if downloaded ;
	async syncRemoteItem(type: string, id: number): Promise<number> {
		
		console.debug('  syncRemoteItem');
		
		var retVal = 0;

		// If the direction is 'none', return early and do nothing
		if (this.settings.syncDirection == 'none' || this.settings.syncDirection == 'push') {
			retVal = 0;
		} else {
		
			//new Notice(`Syncing ${type} #${id} ...`);
			
			console.info(`Sync single ${type} from remote #${id}...`);
			
			var insert = false;
			
			var remote = this.getDbRemoteItem(id, type);
			console.debug(remote);
			
			if(remote == undefined) {
				
				console.debug('remote is undefined');
			
				var trash = this.getDbRemoteTrashedItem(id, type);
				console.debug(trash);
				
				if (trash != undefined) {
					console.debug('trash exists');
				
					var localTrash = this.getDbLocalItemFromRemote(trash);
					console.debug(localTrash);
					
					// deleted from remote
					if (this.settings.syncDirection == 'pull' || this.settings.syncDirection == 'both') {
						
						if (localTrash != undefined && this.compareSyncDates(trash.lastModified, localTrash.lastSynced)) {
						
							if (!this.compareSyncDates(localTrash.lastModified, localTrash.lastSynced)) {
								// trash localTrash file or folder and remove entry from map & remote DB
								const lFile = this.app.vault.getAbstractFileByPath(localTrash.path);
								
								if(lFile != null) await this.app.vault.trash(lFile, false);
			
								this.removeDbFullMapFromLocal(localTrash);
							
								this.removeDbLocalItem(localTrash);
								
								this.removeDbRemoteItem(trash);
								
								new Notice('Item "${localTrash.path}" has been deleted.');
								
								console.info('Item "${localTrash.path}" has been deleted on local.');
								
								return 2;
								
							} else {
								
								// conflict
						
								const resolution = await this.showConflictResolutionModal(localTrash.path);
								
								if (resolution == 'bookstack') {
							
									return await this.pullRemoteContent(localTrash);
									
								} else if (resolution == 'obsidian') {
									
									return await this.pushLocalContent(trash);
									
								} else
									return 0;
							}
						}
					}
								
					return 0;
					
				} else {
								
					var remoteItem;
				
					try {
						if (type == 'bookshelf') remoteItem = await this.bookstack.getShelfById(id);
						else if (type == 'book') remoteItem = await this.bookstack.getBookById(id);
						else if (type == 'chapter') remoteItem = await this.bookstack.getChapterById(id);
						else remoteItem = await this.bookstack.getPageById(id);
					
						remote = this.createDbRemoteItem(type, remoteItem.id, remoteItem.name, (new Date(remoteItem.updated_at)).toString(), undefined, ((type == 'chapter' || type == 'page') ? remoteItem.book_id : undefined), ((type == 'page' && remoteItem.chapter_id != undefined && remoteItem.chapter_id != null) ? remoteItem.chapter_id : undefined));
						console.debug(remote);
						
						this.pushDbRemoteItem(remote);
						
						await this.reconciliateRemoteWithShelves();
					} catch (error) {
						console.error('Error getting '+ type +' details:', error);
						new Notice('Error, please check logs.');
						return -1;
					}
				
				}
				
			}
			
			var local = this.getDbLocalItemFromRemote(remote);
			console.debug(local);
					
			if(local == undefined) {  // Never synced before
				
				console.debug('local is undefined');
				
				insert = true;
				
				var parent = this.getDbLocalParentFromRemote(remote);
				console.debug(parent);
				
				if (parent == undefined && remote.type != 'bookshelf') {
				
					console.debug('parent is undefined');
					
					// get type and id for recursive call.
					var missTag;
					var missId;
					
					if (remote.type == 'book') {
						missTag = 'bookshelf';
						missId = remote.shelfId;
					} else if (remote.type == 'chapter') {
						missTag = 'book';
						missId = remote.bookId;
					}
					
					if (missTag != undefined && missId != undefined) await this.syncRemoteItem(missTag, missId);
					
					parent = this.getDbLocalParentFromRemote(remote);
					console.debug(parent);
				}
				
				if (parent != undefined) {  // push to bookstack if direction is compatible
				
					console.debug('parent is undefined (2)');
				
					if (this.settings.syncDirection == 'pull' || this.settings.syncDirection == 'both') {
								
						var remoteItem;
						
						try {
							if (type == 'bookshelf') remoteItem = await this.bookstack.getShelfById(id);
							else if (type == 'book') remoteItem = await this.bookstack.getBookById(id);
							else if (type == 'chapter') remoteItem = await this.bookstack.getChapterById(id);
							else remoteItem = await this.bookstack.getPageById(id);
						
							var newItemPath = parent.path + '/' + this.sanitizeName(remoteItem.name) + (type == 'page' ? '.md' : '');
							
							var newFileOrFolder;
							
							local = this.getDbLocalItemByPath(newItemPath);
							console.debug(local);
							
							if (local == undefined) {
								
								console.debug('local is undefined');
								
								if (type == 'page') {
									var content = '';
									try {
										content = await this.bookstack.getPageMarkdownById(id);
									} catch (error) {
										console.error('Error getting '+ type +' content:', error);
										throw error;
									}
									const tags = this.extractTags(content);
									newFileOrFolder = await this.app.vault.create(newItemPath, this.injectTags(content, tags)) as TFile;
								} else {
									newFileOrFolder = await this.app.vault.createFolder(newItemPath) as TFolder;
								}
								
								if (newFileOrFolder == null) {
									
									retVal = -1;
								
									new Notice('Could not create new item!');
									
									console.error('Error when writing new item!');
									
								} else {
									
									const stats = await this.app.vault.adapter.stat(newFileOrFolder.path);
									const offsetDate = new Date(new Date((stats != null) ? stats.mtime : Date.now()).getTime());
									
									local = this.createDbLocalItem(newFileOrFolder.path, (new Date(offsetDate.getTime() + 1000)).toString(), offsetDate.toString());
									
									this.addDbFullMap(local, remote);
									
									retVal = 2;
								
								}
								
							} else {
									
								retVal = -1;
							
								new Notice('Duplicate ${type}: "${remote.name}"!');
								
								console.warn('Duplicate ${type}: "${remote.name}".');
								
							}
						} catch (error) {
							console.error('Error getting '+ type +' details:', error);
							new Notice('Error, please check logs.');
							retVal = -1;
						}
						
					} else {
					
						console.warn('The file does not exist on local, but the direction is not compatible for a sync. Cancelling operation.');
						
						retVal = 0;
						
					}
					
				} else if (parent == undefined && type == 'bookshelf') {
					try {
						const remoteShelf = await this.bookstack.getShelfById(id);
					
						const newFolderPath = this.sanitizeName(remoteShelf.name);
						
						const newShelfFolder = await this.app.vault.createFolder(`/${newFolderPath}`);
						
						const offsetDate = new Date(Date.now());
						
						local = this.createDbLocalItem(newShelfFolder.path, (new Date(Date.now() + 1000)).toString(), offsetDate.toString());
						
						this.addDbFullMap(local, remote);
						
						retVal = 2;
					} catch (error) {
						console.error('Error getting shelf details:', error);
						new Notice('Error, please check logs.');
						return -1;
					}
					
				} else {
			
					new Notice(`Error, no parent found on remote for ${type} #${id}!`);
					
					console.error(`Error, no parent found on remote for ${type} #${id}!`);
					
					retVal = -1;
				
				}
			}
			
			if (local != undefined) {  // if local file already exists
				
				console.debug('local is not undefined');
			
				if (this.settings.syncDirection == 'pull') {
					// check dates, resolve conflict if needed, pull updated folder or content if needed
					
					if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
					
						if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(local.path);
							if (resolution != 'bookstack') 
								retVal = 0;
							else 
								retVal = await this.pullRemoteContent(local);
						} else if (this.compareSyncDates(remote.lastModified, local.lastModified))
							retVal = await this.pullRemoteContent(local);
					}
					
				} else if (this.settings.syncDirection == 'both') {
				
					// check dates, resolve conflict if needed, push updated content if needed
					
					if (this.compareSyncDates(remote.lastModified, local.lastSynced)) {
						
						if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
						
							const resolution = await this.showConflictResolutionModal(local.path);
							
							if (resolution == 'bookstack') {
						
								retVal = await this.pullRemoteContent(local);
								
							} else if (resolution == 'obsidian') {
								
								console.debug('pushing local content (3)');
								
								retVal = await this.pushLocalContent(remote);
								
							} else
								retVal = 0;
							
						} else if (this.compareSyncDates(local.lastModified, remote.lastModified)) {
							
							console.debug('pushing local content (2)');
							
							retVal = await this.pushLocalContent(remote);
							
						}
					} else if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
						
						// push instead if local file is more recent
						if (this.compareSyncDates(local.lastModified, local.lastSynced)) {
							
							console.debug('pushing local content (1)');
							
							retVal = await this.pushLocalContent(remote);
							
						}
					}
				}

				if (retVal > 0) new Notice(`Note '${remote.name}' has been synced.`);
				
			} else {
			
				new Notice('An error occured, check logs for details.');
				console.error('Error getting or creating remote file. Cancelling sync.');
				
				retVal = -1;
				
			}
		}
		
		this.saveDatabase();
		
		console.debug('  /syncRemoteItem');
		
		return retVal;
	}
	
	async pullRemoteContent(local: LocalElement): Promise<number> {
		
		console.debug('pullRemoteContent');
		
		var remote = this.getDbRemoteItemFromLocal(local);
		
		console.debug(remote);
		
		if (remote == undefined) return -1;
	
		if (remote.type == 'page') {
			try {
				var remoteItem = await this.bookstack.getPageById(remote.id);
				var remoteContent = await this.bookstack.getPageMarkdownById(remote.id);
			
				remote = this.updateDbRemoteModifiedDate(remote, new Date(remoteItem.updated_at));
				
				if (remote == undefined) return -1;
				
				const sanitizedName = this.sanitizeName(remoteItem.name);
				
				const futurePath = this.projectItemPathFromRemote(remote);
				
				var targetFile = this.app.vault.getAbstractFileByPath(futurePath) as TFile;
				
				if (local.path != futurePath) {
					
					if (targetFile != null) await this.app.vault.rename(targetFile, futurePath);
					
					const tLocal = this.updateDbLocalPath(local, futurePath);
					
					if (tLocal != undefined) local = tLocal;
					
					targetFile = this.app.vault.getAbstractFileByPath(futurePath) as TFile;
				
					if (local == undefined) return -1;
					
				}
				
				const content = await this.app.vault.read(targetFile);
				
				const tags = this.extractTags(remoteContent);
				
				remoteContent = this.injectTags(remoteContent, tags);
				
				if (content != remoteContent) await this.app.vault.modify(targetFile, remoteContent);
				
				this.updateDbLocalModifiedDate(local, new Date(targetFile.stat.mtime));
			} catch (error) {
				console.error('Error getting '+ remote?.type +' details:', error);
				new Notice('Error, please check logs.');
				return -1;
			}
			
		} else {
		
			var remoteItem;
			
			try {
				if (remote.type == 'bookshelf') remoteItem = await this.bookstack.getShelfById(remote.id);
				else if (remote.type == 'book') remoteItem = await this.bookstack.getBookById(remote.id);
				else if (remote.type == 'chapter') remoteItem = await this.bookstack.getChapterById(remote.id);
			
				remote = this.updateDbRemoteModifiedDate(remote, new Date(remoteItem.updated_at));
				
				if (remote == undefined) return -1;
				
				const sanitizedName = this.sanitizeName(remoteItem.name);
				
				const futurePath = this.projectItemPathFromRemote(remote);
				
				var targetFolder = this.app.vault.getAbstractFileByPath(futurePath) as TFolder;
				
				if (local.path != targetFolder.path) {
					
					if (targetFolder != null) await this.app.vault.rename(targetFolder, futurePath);
					
					const tLocal = this.updateDbLocalPath(local, futurePath);
					
					if (tLocal != undefined) local = tLocal;
					
					if (local == undefined) return -1;
					
					targetFolder = this.app.vault.getAbstractFileByPath(futurePath) as TFolder;
					
					const stats = await this.app.vault.adapter.stat(targetFolder.path);
					
					this.updateDbLocalModifiedDate(local, new Date((stats != null) ? stats.mtime : Date.now()).toString());
					
				}
			} catch (error) {
				console.error('Error getting '+ remote?.type +' details:', error);
				new Notice('Error, please check logs.');
				return -1;
			}
		}
			
		this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000).toString());
		
		return 2;
		
	}
	
	async pushLocalContent(remote: RemoteElement): Promise<number> {
		
		var local = this.getDbLocalItemFromRemote(remote);
		
		if (local == undefined) return -1;
	
		if (remote.type == 'page') { // page
			
			const content = await this.app.vault.adapter.read(local.path);
			const tags = this.extractTags(content);
			
			try {
				const updated = await this.bookstack.updatePage(remote.bookId, remote.chapterId, remote.id, remote.name, this.cleanTagsFromContent(content), tags);
			
				this.updateDbRemoteModifiedDate(remote, new Date(updated.updated_at));
				
				if(updated == undefined) {
					new Notice('Error when updating existing page. Operation cancelled.');
					console.error('Could not update the remote resource.');
					return -1;
				}
			} catch (error) {
				console.error('Error updating page:', error);
				new Notice('Error, please check logs.');
				return -1;
			}
			
		} else {
			var updated;
			
			try {
				if (remote.type == 'bookshelf') updated = await this.bookstack.updateShelf(remote.id, remote.name);
				else if (remote.type == 'book') updated = await this.bookstack.updateBook(remote.id, remote.name);
				else if (remote.type == 'chapter' && remote.bookId != undefined) updated = await this.bookstack.updateChapter(remote.bookId, remote.id, remote.name);
			
				this.updateDbRemoteModifiedDate(remote, new Date(updated.updated_at));
				
				if(updated == undefined) {
					new Notice('Error when updating existing item. Operation cancelled.');
					console.error('Could not update the remote resource.');
					return -1;
				}
			} catch (error) {
				console.error('Error updating '+ remote.type +':', error);
				new Notice('Error, please check logs.');
				return -1;
			}
		}
			
		this.updateDbLocalSyncDate(local, new Date(Date.now() + 1000).toString());
		
		return 1;
		
	}

	sanitizeName(name: string | undefined): string {
		if (name == undefined) name = String(name);
		// List of invalid characters: * " \ / < > : | ?
		// Replace them with an underscore or remove them
		return name.replace(/[\\/*"<>:|?]/g, '_');
	}

    extractTags(content: string): Tag[] {
        const tagPattern = /[, ]#([^\s#]{4,})/g;
        const tags = [];
        let match;
		
        while ((match = tagPattern.exec(content)) !== null) {
            const tag_raw = this.unsanitizeTag(match[1]);
			var tag_value = '';
			var tag_name = tag_raw;
			
			if(tag_raw.indexOf('/') > -1) {
				tag_name = tag_raw.split('/')[0];
				tag_value = tag_raw.split('/')[1];
			}
			
			const tag = { name: tag_name, value: tag_value };
			
			tags.push(tag);
        }
		
        return tags;
    }
	
	cleanTagsFromContent(content: string): string {
		
		const lines = content.split('\n');
		
		if (lines[lines.length - 1].startsWith('Tags: ')) {
			lines.splice(lines.length - 1, 1);
		}
		
		content = lines.join('\n');
		
		return content;
	
	}

	sanitizeTag(tag: string | undefined): string {
		if (tag == undefined) tag = String(tag);
		return tag.replace(/[ #]/g, '_');
	}

	unsanitizeTag(sanitized_name: string | undefined): string {
		if (sanitized_name == undefined) sanitized_name = String(sanitized_name);
		// List of invalid characters: * " \ / < > : | ?
		// Replace them with an underscore or remove them
		return sanitized_name.replace('_', ' ');
	}

    injectTags(content: string, tags: Tag[]): string {
		if (tags.length > 0)
			content = content + "\n\n" + 'Tags:';
		
		for(var tag of tags) {
			const val = this.sanitizeTag(tag.value ? tag.name + '/' + tag.value : tag.name);
			content = content + ' #' + val;
		}
		
        return content;
    }

	private compareSyncDates(localModified: string | number | undefined, remoteModified: string | number | undefined): boolean {
				
		if (!localModified || !remoteModified) {
			console.log('invalid date');
			console.log(localModified);
			console.log(remoteModified);
			return true; // If any date is missing, we assume an update is needed
		}
		
		return new Date(localModified) > new Date(remoteModified);
	}

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
	
	public createBookstack() {
		this.bookstack = new Bookstack(this.settings.baseUrl, this.settings.apiTokenId, this.settings.apiTokenSecret)
	}
}

class BookStackSyncSettingTab extends PluginSettingTab {
    plugin: BookStackSync;

    constructor(app: App, plugin: BookStackSync) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;

        containerEl.empty();
        containerEl.createEl('h2', { text: 'Settings for Obsidian to BookStack Plugin' });

        new Setting(containerEl)
            .setName('BookStack Base URL')
            .setDesc('The base URL of your BookStack instance.')
            .addText(text => text
                .setPlaceholder('https://your-bookstack.com')
                .setValue(this.plugin.settings.baseUrl)
                .onChange(async (value) => {
                    this.plugin.settings.baseUrl = value;
					this.plugin.createBookstack();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('API Token ID')
            .setDesc('Your BookStack API token ID.')
            .addText(text => text
                .setPlaceholder('Enter API Token ID')
                .setValue(this.plugin.settings.apiTokenId)
                .onChange(async (value) => {
                    this.plugin.settings.apiTokenId = value;
					this.plugin.createBookstack();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('API Token Secret')
            .setDesc('Your BookStack API token secret.')
            .addText(text => text
                .setPlaceholder('Enter API Token Secret')
                .setValue('**************************')
                .onChange(async (value) => {
                    this.plugin.settings.apiTokenSecret = value;
					this.plugin.createBookstack();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Sync Mode')
            .setDesc('Choose between live sync and manual sync.')
            .addDropdown(dropdown => dropdown
                .addOption('live', 'Live Sync')
                .addOption('manual', 'Manual Sync')
                .setValue(this.plugin.settings.syncMode)
                .onChange(async (value) => {
                    this.plugin.settings.syncMode = value as 'live' | 'manual';
                    if (value === 'live') {
                        this.plugin.enableLiveSync();
                    } else {
                        this.plugin.disableLiveSync();
                    }
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Sync Direction')
            .setDesc('Set the default sync direction. This will be used if no direction is set.')
            .addDropdown(dropdown => dropdown
                .addOption('none', 'None')
                .addOption('pull', 'Pull')
                .addOption('push', 'Push')
                .addOption('both', 'Both')
                .setValue(this.plugin.settings.syncDirection)
                .onChange(async (value) => {
                    this.plugin.settings.syncDirection = value as 'none' | 'pull' | 'push' | 'both';
                    await this.plugin.saveSettings();
                }));
  
        new Setting(containerEl)
            .setName('Targets')
            .setDesc('Set the top-level folders to be synced with BookStack. Unselected entries will be ignored.');
		
		const all = this.app.vault.getAllLoadedFiles();
		const topLevelFolders = all.filter((i: any) => i instanceof TFolder && i.path.split('/').length == 1);
		
        var select = containerEl.createEl('select');
		select.setAttribute("multiple","");
		
		for (const f of topLevelFolders) {
			var opt = new Option(f.path, f.name);
			if (this.plugin.settings.syncTargets.indexOf(f.path) > -1) opt.setAttribute("selected", "selected");
			select.options.add(opt);
		}
		
		for (const s of this.plugin.database.remote.filter((i: any) => i.type == 'bookshelf')) {
			var opt = new Option(this.plugin.sanitizeName(s.name), this.plugin.sanitizeName(s.name));
			if (this.plugin.settings.syncTargets.indexOf(this.plugin.sanitizeName(s.name)) > -1) opt.setAttribute("selected", "selected");
			
			if (!Object.values(select.options).some((i: any) => i.value == opt.value)) select.options.add(opt);
		}
		
		select.style.width = "100%";
		select.style.height = "250px";
		
		select.addEventListener('click', async (evt) => {
			for(const opt of select.options) {
				if (opt.selected && this.plugin.settings.syncTargets.indexOf(opt.value) == -1) this.plugin.settings.syncTargets.push(opt.value);
				else if (!opt.selected && this.plugin.settings.syncTargets.indexOf(opt.value) > -1) this.plugin.settings.syncTargets.splice(this.plugin.settings.syncTargets.indexOf(opt.value), 1);
			}
			
			await this.plugin.saveSettings();
			
			return;
		});
    }
}

class InitialSyncModal extends Modal {
    private resolve: (value: string) => void;

    constructor(app: App, resolve: (value: string) => void) {
        super(app);
        this.resolve = resolve;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: 'First Run: Select Initial Sync Direction' });

        contentEl.createEl('button', { text: 'Push (Local to BookStack)' }).addEventListener('click', () => {
            this.resolve('push');
            this.close();
        });

        contentEl.createEl('button', { text: 'Pull (BookStack to Local)' }).addEventListener('click', () => {
            this.resolve('pull');
            this.close();
        });

        contentEl.createEl('button', { text: 'Both' }).addEventListener('click', () => {
            this.resolve('both');
            this.close();
        });

        contentEl.createEl('button', { text: 'None' }).addEventListener('click', () => {
            this.resolve('nothing');
            this.close();
        });
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}

class SyncDirectionModal extends Modal {
    private resolve: (value: string) => void;

    constructor(app: App, resolve: (value: string) => void) {
        super(app);
        this.resolve = resolve;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: 'Select Sync Direction' });

        contentEl.createEl('button', { text: 'Push' }).addEventListener('click', () => {
            this.resolve('push');
            this.close();
        });

        contentEl.createEl('button', { text: 'Pull' }).addEventListener('click', () => {
            this.resolve('pull');
            this.close();
        });

        contentEl.createEl('button', { text: 'Both' }).addEventListener('click', () => {
            this.resolve('both');
            this.close();
        });

        contentEl.createEl('button', { text: 'Cancel' }).addEventListener('click', () => {
            this.resolve('nothing');
            this.close();
        });
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}

class ConflictResolutionModal extends Modal {
    private resolve: (value: string) => void;
    private object;

    constructor(app: App, resolve: (value: string) => void, object: string) {
        super(app);
        this.resolve = resolve;
        this.object = object;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: 'Conflict Detected - Select Resolution' });
		
        contentEl.createEl('p', { text: `The target for ${this.object} has been modified. Which version do you want to keep?` });

        contentEl.createEl('button', { text: 'Obsidian' }).addEventListener('click', () => {
            this.resolve('obsidian');
            this.close();
        });

        contentEl.createEl('button', { text: 'BookStack' }).addEventListener('click', () => {
            this.resolve('bookstack');
            this.close();
        });

        contentEl.createEl('button', { text: 'Cancel' }).addEventListener('click', () => {
            this.resolve('nothing');
            this.close();
        });
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}

export class Bookstack {
    public baseUrl: string;
    private apiTokenId: string;
    private apiTokenSecret: string;
    private headers: { [key: string]: string };

    constructor(baseUrl: string, apiTokenId: string, apiTokenSecret: string) {
        this.baseUrl = baseUrl;
        this.apiTokenId = apiTokenId;
        this.apiTokenSecret = apiTokenSecret;
        this.headers = {
            'Authorization': `Token ${this.apiTokenId}:${this.apiTokenSecret}`,
            'Content-Type': 'application/json'
        };
    }

    // Method to list all shelves
    async listShelves(extended: boolean = false): Promise<any[]> {
        const baseUrl = `${this.baseUrl}/api/shelves`;
		const pageSize = 100;
		var ret: any[] = [];
		var fRet: any[] = [];
		var total = 0;
		var offset = 0;
		
        try {
			do {
				var newData = [];
				const url = `${baseUrl}?count=${pageSize}&offset=${offset}`;
				const response = await axios.get(url, { headers: this.headers });
				
				if(response.data.data) newData = response.data.data;
				
				ret = [ ...ret, ...newData];
				
				offset = offset + pageSize
				total = response.data.total ? response.data.total : 0;
			} while (offset < total);
			
			if(extended) {
				for (const a of ret) {
					fRet.push(await this.getShelfById(a.id));
				}
			} else {
				fRet = ret;
			}
			
            return fRet;
        } catch (error) {
            console.error('Error listing shelves:', error);
            throw error;
        }
    }

    async listBooks(): Promise<any[]> {
        const baseUrl = `${this.baseUrl}/api/books`;
		const pageSize = 100;
		var ret: any[] = [];
		var total = 0;
		var offset = 0;
		
        try {
			do {
				var newData = [];
				const url = `${baseUrl}?count=${pageSize}&offset=${offset}`;
				const response = await axios.get(url, { headers: this.headers });
				
				if(response.data.data) newData = response.data.data;
				
				ret = [ ...ret, ...newData];
				
				offset = offset + pageSize
				total = response.data.total ? response.data.total : 0;
			} while (offset < total);
			
            return ret;
        } catch (error) {
            console.error('Error listing books:', error);
            throw error;
        }
    }

    async listChapters(): Promise<any[]> {
        const baseUrl = `${this.baseUrl}/api/chapters`;
		const pageSize = 100;
		var ret: any[] = [];
		var total = 0;
		var offset = 0;
		
        try {
			do {
				var newData = [];
				const url = `${baseUrl}?count=${pageSize}&offset=${offset}`;
				const response = await axios.get(url, { headers: this.headers });
				
				if(response.data.data) newData = response.data.data;
				
				ret = [ ...ret, ...newData];
				
				offset = offset + pageSize
				total = response.data.total ? response.data.total : 0;
			} while (offset < total);
			
            return ret;
        } catch (error) {
            console.error('Error listing chapters:', error);
            throw error;
        }
    }

    async listPages(): Promise<any[]> {
        const baseUrl = `${this.baseUrl}/api/pages`;
		const pageSize = 100;
		var ret: any[] = [];
		var total = 0;
		var offset = 0;
		
        try {
			do {
				var newData = [];
				const url = `${baseUrl}?count=${pageSize}&offset=${offset}`;
				const response = await axios.get(url, { headers: this.headers });
				
				if(response.data.data) newData = response.data.data;
				
				ret = [ ...ret, ...newData];
				
				offset = offset + pageSize
				total = response.data.total ? response.data.total : 0;
			} while (offset < total);
			
            return ret;
        } catch (error) {
            console.error('Error listing pages:', error);
            throw error;
        }
    }

    async listTrashed(): Promise<any[]> {
        const baseUrl = `${this.baseUrl}/api/recycle-bin`;
		const pageSize = 100;
		var ret: any[] = [];
		var total = 0;
		var offset = 0;
		
        try {
			do {
				var newData = [];
				const url = `${baseUrl}?count=${pageSize}&offset=${offset}`;
				const response = await axios.get(url, { headers: this.headers });
				
				if(response.data.data) newData = response.data.data;
				
				ret = [ ...ret, ...newData];
				
				offset = offset + pageSize
				total = response.data.total ? response.data.total : 0;
			} while (offset < total);
			
            return ret;
        } catch (error) {
            console.error('Error listing pages:', error);
            throw error;
        }
    }

	async removeBookToShelf(shelfId: number, bookId: number): Promise<any> {
		const url = `${this.baseUrl}/api/shelves/${shelfId}`;
		const shelfData = await this.getShelfById(shelfId);

		// Add the new book to the existing list of books in the shelf
		const updatedBookIds = [...shelfData.books.map((b: any) => b.id)];

		const data = {
			books: updatedBookIds.filter((i: any) => i != bookId)
		};

		try {
			const response = await axios.put(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error removing book to shelf:', error);
			throw error;
		}
	}

	async addBookToShelf(shelfId: number, bookId: number): Promise<any> {
		const url = `${this.baseUrl}/api/shelves/${shelfId}`;
		const shelfData = await this.getShelfById(shelfId);

		// Add the new book to the existing list of books in the shelf
		const updatedBookIds = [...shelfData.books.map((b: any) => b.id), bookId];

		const data = {
			books: updatedBookIds
		};

		try {
			const response = await axios.put(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error adding book to shelf:', error);
			throw error;
		}
	}

    async getShelfById(shelfId: number): Promise<any> {
        const url = `${this.baseUrl}/api/shelves/${shelfId}`;
        try {
            const response = await axios.get(url, { headers: this.headers });
            return response.data;
        } catch (error) {
            console.error('Error fetching shelf by ID:', error);
            throw error;
        }
    }

    async getBookById(bookId: number): Promise<any> {
        const url = `${this.baseUrl}/api/books/${bookId}`;
        try {
            const response = await axios.get(url, { headers: this.headers });
            return response.data;
        } catch (error) {
            console.error('Error fetching book by ID:', error);
            throw error;
        }
    }

    async getChapterById(chapterId: number): Promise<any> {
        const url = `${this.baseUrl}/api/chapters/${chapterId}`;
        try {
            const response = await axios.get(url, { headers: this.headers });
            return response.data;
        } catch (error) {
            console.error('Error fetching chapter by ID:', error);
            throw error;
        }
    }

    // Method to create a new shelf
    async createShelf(name: string, description: string = ''): Promise<any> {
        const url = `${this.baseUrl}/api/shelves`;
        const data = {
            name: name,
            description: description
        };

        try {
            const response = await axios.post(url, data, { headers: this.headers });
            return response.data;
        } catch (error) {
            console.error('Error creating shelf:', error);
            throw error;
        }
    }

	async createBook(name: string, shelfId: number | null, description: string = ''): Promise<any> {
		const url = `${this.baseUrl}/api/books`;
		const data = {
			name: name,
			description: description
		};

		try {
			const response = await axios.post(url, data, { headers: this.headers });
			const newBook = response.data;

			// After creating the book, add it to the shelf
			if (shelfId != null) {
				const r = await this.addBookToShelf(shelfId, newBook.id);
				if(!r) newBook.shelf_id = r.id;
			}

			return newBook;
		} catch (error) {
			console.error('Error creating book:', error);
			throw error;
		}
	}

    async createChapter(name: string, bookId: number, description: string = ''): Promise<any> {
		const url = `${this.baseUrl}/api/chapters`;
		const data = {
			name: name,
			book_id: bookId,
			description: description
		};

		try {
			const response = await axios.post(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error creating chapter:', error);
			throw error;
		}
	}

	async createPage(bookId: number, chapterId: number | null, name: string, content: string, tags: Tag[] = []): Promise<any> {
		const url = `${this.baseUrl}/api/pages`;
		let data;
		
		if (chapterId != null) {
			data = {
				chapter_id: chapterId,
				name: name,
				markdown: content,
				tags: tags
			};
		} else {
			data = {
				book_id: bookId,
				name: name,
				markdown: content,
				tags: tags
			};
		}

		try {
			const response = await axios.post(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error creating page:', error);
			throw error;
		}
	}

    async updateShelf(shelfId: number, name: string): Promise<any> {
        const url = `${this.baseUrl}/api/shelves/${shelfId}`;
        let data;
        
		data = {
			name: name
		};
		
		try {
			const response = await axios.put(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error updating shelf:', error);
			throw error;
		}
    }

    async updateBook(bookId: number, name: string): Promise<any> {
        const url = `${this.baseUrl}/api/books/${bookId}`;
        let data;
        
		data = {
			name: name
		};
		
		try {
			const response = await axios.put(url, data, { headers: this.headers });
			return response.data;
		} catch (error) {
			console.error('Error updating book:', error);
			throw error;
		}
    }

    async updateChapter(bookId: number | undefined, chapterId: number | undefined, name: string): Promise<any> {
        const url = `${this.baseUrl}/api/chapters/${chapterId}`;
        let data;
        
        if (bookId !== undefined && chapterId !== undefined) {
			data = {
				book_id: bookId,
				name: name
			};
            
            try {
                const response = await axios.put(url, data, { headers: this.headers });
                return response.data;
            } catch (error) {
                console.error('Error updating chapter:', error);
                throw error;
            }
        }
    }

	async updatePage(bookId: number | undefined, chapterId: number | undefined, pageId: number | undefined, name: string | undefined, content: string | undefined, tags: Tag[] | undefined): Promise<any> {
		const url = `${this.baseUrl}/api/pages/${pageId}`;
		let data;
		
		if (pageId !== undefined) {
			if (chapterId != undefined) {
				data = {
					chapter_id: chapterId,
					name: name
				};
			} else {
				data = {
					book_id: bookId,
					name: name,
				};
			}
			
			data = { ...data, ...(content != undefined ? { markdown: content } : {}) };
			data = { ...data, ...(tags != undefined ? { tags: tags } : {}) };
			
			var dataStr = JSON.stringify(data);

			try {
				const response = await axios.put(url, data, { headers: this.headers });
				return response.data;
			} catch (error) {
				console.error('Error updating page:', error);
				throw error;
			}
		}
	}

    async getPageById(pageId: number): Promise<any> {
        const url = `${this.baseUrl}/api/pages/${pageId}`;

        try {
            const response = await axios.get(url, { headers: this.headers });
            return response.data;
        } catch (error) {
            console.error('Error fetching page by ID:', error);
            throw error;
        }
    }

    async getPageMarkdownById(pageId: number): Promise<any> {
        const url = `${this.baseUrl}/api/pages/${pageId}/export/markdown`;

        try {
            const response = await axios.get(url, { headers: this.headers });
            return response.data.split("\n").slice(2).join("\n");
        } catch (error) {
            console.error('Error fetching page markdown by ID:', error);
            throw error;
        }
    }

    async deleteShelf(shelfId: number): Promise<void> {
        const url = `${this.baseUrl}/api/shelves/${shelfId}`;
        try {
            await axios.delete(url, { headers: this.headers });
        } catch (error) {
            console.error(`Error deleting shelf with ID ${shelfId}:`, error);
            throw error;
        }
    }

    async deleteBook(bookId: number): Promise<void> {
        const url = `${this.baseUrl}/api/books/${bookId}`;
        try {
            await axios.delete(url, { headers: this.headers });
        } catch (error) {
            console.error(`Error deleting book with ID ${bookId}:`, error);
            throw error;
        }
    }

    async deleteChapter(chapterId: number): Promise<void> {
        const url = `${this.baseUrl}/api/chapters/${chapterId}`;
        try {
            await axios.delete(url, { headers: this.headers });
        } catch (error) {
            console.error(`Error deleting chapter with ID ${chapterId}:`, error);
            throw error;
        }
    }

	async deletePage(pageId: number): Promise<void> {
        const url = `${this.baseUrl}/api/pages/${pageId}`;
        try {
            await axios.delete(url, { headers: this.headers });
        } catch (error) {
            console.error(`Error deleting page with ID ${pageId}:`, error);
            throw error;
        }
    }

	async uploadAttachment(vault: Vault, bookId: number, filePath: string): Promise<any> {
		const url = `${this.baseUrl}/api/attachments/upload`;
		const formData = new FormData();
		const file = await vault.adapter.readBinary(filePath);

		formData.append('file', new Blob([file]), filePath.split('/').pop()!);
		formData.append('uploaded_to', bookId.toString());

		const config = {
			headers: {
				...this.headers,
				...formData.getHeaders()
			}
		};

		try {
			const response = await axios.post(url, formData, config);
			return response.data;
		} catch (error) {
			console.error('Error uploading attachment:', error);
			throw error;
		}
	}

}