export interface Course {
  id: string;
  name: string;
  code: string;
  term?: string;
  url: string;
}

export interface Resource {
  id: string;
  courseId: string;
  parentId?: string;
  name: string;
  kind: 'folder' | 'file' | 'page' | 'link' | 'unsupported';
  url: string;
  path: string[];
  body?: string;
  modified?: string;
  downloadUrl?: string;
  reason?: string;
}

export interface Catalog {
  course: Course;
  resources: Resource[];
  scannedAt: string;
  warnings: string[];
}

export interface AnnouncementLink {
  name: string;
  url: string;
  kind: 'attachment' | 'course_content' | 'external' | 'link' | 'image';
}

export interface Announcement {
  id: string;
  courseId: string;
  title: string;
  author: string | null;
  postedAt: string | null;
  postedAtRaw: string;
  body: string;
  links: AnnouncementLink[];
  url: string;
}

export interface Config {
  baseUrl: string;
  downloadRoot: string;
  courseDirectories: Record<string, string>;
  browserChannel: 'msedge' | 'chrome' | 'chromium';
}

export interface Receipt {
  resourceId: string;
  file: string;
  hash: string;
  etag?: string;
  lastModified?: string;
  bytes: number;
  savedAt: string;
}

export interface ItemResult {
  id: string;
  name: string;
  status: 'downloaded' | 'updated' | 'unchanged' | 'failed' | 'unsupported';
  file?: string;
  message?: string;
}

export interface Job {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  startedAt: string;
  finishedAt?: string;
  courseIds: string[];
  resourceIds?: string[];
  results: ItemResult[];
  warnings: string[];
  error?: string;
  pid?: number;
  bootId?: string;
  concurrency?: number;
}

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
  partitionKey?: string;
}

export interface StoredLocalStorageEntry {
  name: string;
  value: string;
}

export interface StoredOrigin {
  origin: string;
  localStorage: StoredLocalStorageEntry[];
  indexedDB?: unknown[];
}

export interface SessionState {
  cookies: StoredCookie[];
  origins: StoredOrigin[];
}

export type AuthHealthState = 'healthy' | 'degraded_upstream' | 'reauth_required';

export interface ProbedFileMetadata {
  url: string;
  finalUrl: string;
  redirected: boolean;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  etag: string | null;
  lastModified: string | null;
}

export class LoginRequired extends Error {
  constructor(
    message = '需要登录 CUHKSZ Blackboard。调用 begin_login 并在学校窗口完成登录，成功后自动保存。',
  ) {
    super(message);
    this.name = 'LoginRequired';
  }
}
