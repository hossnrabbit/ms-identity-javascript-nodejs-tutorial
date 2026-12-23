import { check, NODE, WRAPPER } from './policy.mjs';

const root = 'Common/msal-node-wrapper/src/';
const description = `super(errorCode, "");
        if (errorMessage) {
            this.errorMessage = errorMessage;
            this.message = \`\${errorCode}: \${errorMessage}\`;
        }`;
const migrations = [
    ['msal-node-7/access-denied-description', 'error/AccessDeniedError.ts', [
        ['super(errorCode, errorMessage);', description],
    ]],
    ['msal-node-7/interaction-description-and-suberror', 'error/InteractionRequiredError.ts', [
        ['super(errorCode, errorMessage, subError);', `${description}\n        this.subError = subError || "";`],
    ]],
    ['msal-node-7/replace-legacy-url-parser', 'utils/UrlUtils.ts', [
        ['import { IUri, UrlString } from "@azure/msal-common";\n', ''],
        [`const urlComponents: IUri = new UrlString(url).getUrlComponents();

        if (!urlComponents.Protocol) {
            if (!urlComponents.HostNameAndPort && !url.startsWith("www")) {
                if (!url.startsWith("/")) {
                    return protocol + "://" + host + "/" + url;
                }
                return protocol + "://" + host + url;
            }
            return protocol + "://" + url;
        } else {
            return url;
        }`, `if (!url) throw new TypeError("Expected a non-empty URL");
        if (/^[a-z][a-z\\d+.-]*:/i.test(url)) return url;
        if (url.startsWith("//")) return \`\${protocol}:\${url}\`;
        if (url.startsWith("www")) return \`\${protocol}://\${url}\`;
        return \`\${protocol}://\${host}\${UrlUtils.enforceLeadingSlash(url)}\`;`],
        ['const urlComponents: IUri = new UrlString(url).getUrlComponents();\n        return `/${urlComponents.PathSegments.join("/")}`;',
            'if (!url) throw new TypeError("Expected a non-empty URL");\n        const { pathname } = new URL(url, "http://localhost");\n        return `/${pathname.split("/").filter(Boolean).join("/")}`;'],
    ]],
];

export const sourcePaths = migrations.map(([, path]) => root + path);

export function sourceChanges(sources, updates) {
    const files = {}, recipes = [];
    if (updates.some(u => u.manifest === WRAPPER && u.name === NODE && /^7\./.test(u.to))) {
        for (const [id, path, replacements] of migrations) {
            const file = root + path;
            let text = sources[file];
            if (!text || !replacements.some(([old]) => text.includes(old))) continue;
            for (const [old, replacement] of replacements) {
                check(text.split(old).length === 2, `Ambiguous or partial migration ${id}: ${file}`);
                text = text.replace(old, () => replacement);
            }
            files[file] = text;
            recipes.push({ id, file });
        }
    }
    return { files, recipes };
}
