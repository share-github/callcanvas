import { CallHierarchyData, MethodNode } from './analyzer';

/**
 * Render the call hierarchy data as a markdown document.
 * The whole analysis result is shown (the analyzer already decided its extent).
 * @param data Call hierarchy data from analyzer
 * @param methodSignature Root method signature
 */
export function renderAsMarkdown(
    data: CallHierarchyData,
    methodSignature: string
): string {
    const lines: string[] = [];

    // Header
    lines.push('# Call Hierarchy Analysis');
    lines.push('');
    lines.push(`**Root Method:** \`${methodSignature}\`  `);
    lines.push(`**Generated:** ${new Date().toLocaleString()}`);
    lines.push('');
    lines.push('---');
    lines.push('');

    // Tree view
    const stats: TreeStats = { totalMethods: 0, maxDepth: 0, uniqueMethods: 0 };
    lines.push('## Call Tree');
    lines.push('');
    lines.push('```');
    renderTree(data.root, lines, '', true, new Set(), new Set(), 1, stats);
    lines.push('```');
    lines.push('');

    lines.push('## Statistics');
    lines.push('');
    lines.push(`- **Total Methods:** ${stats.totalMethods}`);
    lines.push(`- **Max Depth:** ${stats.maxDepth}`);
    lines.push(`- **Unique Methods:** ${stats.uniqueMethods}`);
    lines.push('');

    lines.push('## Method Details');
    lines.push('');
    renderMethodList(data.root, lines, new Set());

    return lines.join('\n');
}

/**
 * Render the tree structure with box-drawing characters.
 * A method's callees are expanded once; later occurrences are marked "(see above)"
 * (shared callees would otherwise repeat their whole subtree), and a method already
 * on the current path is marked "(recursive)".
 * @param currentDepth Current depth in the tree (1 = root)
 */
function renderTree(
    node: MethodNode,
    lines: string[],
    prefix: string,
    isLast: boolean,
    path: Set<string>,
    expanded: Set<string>,
    currentDepth: number,
    stats: TreeStats
): void {
    // Current node
    const connector = isLast ? '└─ ' : '├─ ';
    const displayName = node.shortName || extractShortName(node.method);
    const children = node.calls || [];

    const isRecursive = path.has(node.method);
    const seen = !isRecursive && expanded.has(node.method) && children.length > 0;
    const mark = isRecursive ? ' (recursive)' : (seen ? ' (see above)' : '');

    if (prefix === '') {
        // Root node
        lines.push(displayName);
    } else {
        lines.push(prefix + connector + displayName + mark);
    }
    stats.totalMethods++;
    stats.maxDepth = Math.max(stats.maxDepth, currentDepth);
    if (!expanded.has(node.method)) {
        stats.uniqueMethods++;
    }

    if (isRecursive || seen) {
        return;
    }
    expanded.add(node.method);

    // Children
    const childPrefix = prefix + (isLast ? '   ' : '│  ');
    path.add(node.method);
    for (let i = 0; i < children.length; i++) {
        const isChildLast = i === children.length - 1;
        renderTree(children[i], lines, childPrefix, isChildLast, path, expanded, currentDepth + 1, stats);
    }
    path.delete(node.method);
}

/**
 * Extract a short display name from a full method signature.
 */
function extractShortName(fullMethod: string): string {
    // Handle format: package.ClassName#methodName(params)
    const hashMatch = fullMethod.match(/(?:[\w.]+\.)?(\w+)#(\w+)(?:\([^)]*\))?/);
    if (hashMatch) {
        return `${hashMatch[1]}.${hashMatch[2]}()`;
    }

    // Handle format: package.ClassName.methodName()
    const dotMatch = fullMethod.match(/(?:[\w.]+\.)?(\w+)\.(\w+)\(\)/);
    if (dotMatch) {
        return `${dotMatch[1]}.${dotMatch[2]}()`;
    }

    // Handle simple format: ClassName.methodName()
    if (fullMethod.includes('.') && fullMethod.includes('(')) {
        const parts = fullMethod.split('.');
        const lastPart = parts[parts.length - 1];
        const secondLastPart = parts[parts.length - 2];
        if (secondLastPart) {
            return `${secondLastPart}.${lastPart}`;
        }
    }

    return fullMethod;
}

interface TreeStats {
    totalMethods: number;
    maxDepth: number;
    uniqueMethods: number;
}

/**
 * Render a list of all methods with their details.
 */
function renderMethodList(
    node: MethodNode,
    lines: string[],
    visited: Set<string>
): void {
    if (visited.has(node.method)) {
        return;
    }

    visited.add(node.method);

    const shortName = node.shortName || extractShortName(node.method);
    
    const displayableChildren = node.calls || [];
    const callCount = displayableChildren.length;

    lines.push(`### ${shortName}`);
    lines.push('');
    lines.push(`- **Full Name:** \`${node.method}\``);
    
    if (node.file) {
        lines.push(`- **File:** ${node.file}`);
    }
    if (node.line) {
        lines.push(`- **Line:** ${node.line}`);
    }
    
    lines.push(`- **Calls:** ${callCount} method(s)`);
    
    if (callCount > 0) {
        lines.push('- **Called Methods:**');
        for (const child of displayableChildren) {
            const childName = child.shortName || extractShortName(child.method);
            lines.push(`  - \`${childName}\``);
        }
    }
    
    lines.push('');

    for (const child of displayableChildren) {
        renderMethodList(child, lines, visited);
    }
}

