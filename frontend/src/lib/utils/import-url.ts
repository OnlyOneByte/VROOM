export const importUrl = <T>(href: string): Promise<T> => import(href) as Promise<T>;
