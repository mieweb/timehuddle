export declare const APP_STORE_URL: string;
export declare const ANDROID_PACKAGE: string;
export declare const PLAY_STORE_URL: string;
export declare const GET_APP_PATH: string;
export declare const NATIVE_APP_SCHEMES: Readonly<Record<string, string>>;
export declare function isShippedAppId(id: string | undefined | null): boolean;
export declare function nativeSignInScheme(requested: string | undefined | null): string;
export declare function storeUrlForUserAgent(userAgent: string | undefined | null): string | null;
