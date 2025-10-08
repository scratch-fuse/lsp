import {
  createConnection,
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  ProposedFeatures,
  InitializeParams,
  DidChangeConfigurationNotification,
  CompletionItem,
  CompletionItemKind,
  TextDocumentPositionParams,
  TextDocumentSyncKind,
  InitializeResult,
  DocumentDiagnosticReportKind,
  type DocumentDiagnosticReport,
  SemanticTokensBuilder,
  SemanticTokensParams,
  SemanticTokensLegend,
  SymbolInformation,
  SymbolKind,
  Location,
  Range,
  Position,
  SignatureHelp,
  SignatureInformation,
  ParameterInformation,
  Hover,
  MarkupKind
} from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';

import {
  Lexer,
  Parser,
  LexerError,
  ParserError,
  TokenType,
  type Token,
  type ASTNode,
  type Program,
  FunctionDeclaration,
  VariableDeclaration,
  type DecoratorStatement,
  type IdentifierExpression,
  type Parameter
} from '@scratch-fuse/core';
import {
  Compiler,
  CompilerError,
  getProgramInfo,
  ScratchFunction,
  Scope,
  type Variable,
  type Namespace,
  mergeNamespace
} from '@scratch-fuse/compiler';
import { ErrorList } from '@scratch-fuse/utility';
import { Sb3Namespaces } from '@scratch-fuse/builtins';

// Create a connection for the server, using Node's IPC as a transport.
// Also include all preview / proposed LSP features.
const connection = createConnection(ProposedFeatures.all);

// Create a simple text document manager.
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

// Configuration interface
interface FuseSettings {
  maxLineLength: number;
}

// Default settings
const defaultSettings: FuseSettings = { maxLineLength: 2500 };
let globalSettings: FuseSettings = defaultSettings;

// Cache the settings of all open documents
const documentSettings: Map<string, Thenable<FuseSettings>> = new Map();

// Cache AST for each document
const documentASTs: Map<string, ASTNode> = new Map();

// Cache compilation info for each document
interface DocumentCompilationInfo {
  ast: ASTNode;
  variables: Map<string, Variable>;
  funcs: Map<string, ScratchFunction>;
  namespaces: Map<string, Namespace>;
}
const documentCompilationInfo: Map<string, DocumentCompilationInfo> = new Map();

// Helper function to merge namespaces
function mergeNamespaces(
  base: Map<string, Namespace>,
  upper: Map<string, Namespace>
): Map<string, Namespace> {
  const merged = new Map(base);
  for (const [name, namespace] of upper.entries()) {
    if (merged.has(name)) {
      const existing = merged.get(name)!;
      merged.set(name, mergeNamespace(existing, namespace));
    } else {
      merged.set(name, namespace);
    }
  }
  return merged;
}

// Helper function to extract actual statement from DecoratorStatement
function extractStatement(statement: any): any {
  if (statement.type === 'DecoratorStatement') {
    return (statement as DecoratorStatement).target;
  }
  return statement;
}

let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;
let hasDiagnosticRelatedInformationCapability = false;

connection.onInitialize((params: InitializeParams) => {
  const capabilities = params.capabilities;

  // Does the client support the `workspace/configuration` request?
  // If not, we fall back using global settings.
  hasConfigurationCapability = !!(
    capabilities.workspace && !!capabilities.workspace.configuration
  );
  hasWorkspaceFolderCapability = !!(
    capabilities.workspace && !!capabilities.workspace.workspaceFolders
  );
  hasDiagnosticRelatedInformationCapability = !!(
    capabilities.textDocument &&
    capabilities.textDocument.publishDiagnostics &&
    capabilities.textDocument.publishDiagnostics.relatedInformation
  );

  const result: InitializeResult = {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      // Tell the client that this server supports code completion.
      completionProvider: {
        resolveProvider: true,
        triggerCharacters: ['.', '(']
      },
      diagnosticProvider: {
        interFileDependencies: false,
        workspaceDiagnostics: false
      },
      semanticTokensProvider: {
        legend: {
          tokenTypes: [
            'namespace',
            'type',
            'class',
            'enum',
            'interface',
            'struct',
            'typeParameter',
            'parameter',
            'variable',
            'property',
            'enumMember',
            'function',
            'method',
            'macro',
            'keyword',
            'modifier',
            'comment',
            'string',
            'number',
            'regexp',
            'operator'
          ],
          tokenModifiers: [
            'declaration',
            'definition',
            'readonly',
            'static',
            'deprecated',
            'abstract',
            'async',
            'modification',
            'documentation',
            'defaultLibrary'
          ]
        },
        full: true
      },
      // Document symbols (outline)
      documentSymbolProvider: true,
      // Go to definition
      definitionProvider: true,
      // Hover
      hoverProvider: true,
      // Find references
      referencesProvider: true,
      // Signature help
      signatureHelpProvider: {
        triggerCharacters: ['(', ',']
      }
    }
  };
  if (hasWorkspaceFolderCapability) {
    result.capabilities.workspace = {
      workspaceFolders: {
        supported: true
      }
    };
  }
  return result;
});

connection.onInitialized(() => {
  connection.console.log('🚀 FUSE Language Server initialized!');
  if (hasConfigurationCapability) {
    // Register for all configuration changes.
    connection.client.register(
      DidChangeConfigurationNotification.type,
      undefined
    );
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders(_event => {
      connection.console.log('Workspace folder change event received.');
    });
  }
});

connection.onDidChangeConfiguration(change => {
  if (hasConfigurationCapability) {
    // Reset all cached document settings
    documentSettings.clear();
  } else {
    globalSettings = <FuseSettings>(
      (change.settings.fuse || defaultSettings)
    );
  }
});

// Get the settings for a resource
function getDocumentSettings(resource: string): Thenable<FuseSettings> {
  if (!hasConfigurationCapability) {
    return Promise.resolve(globalSettings);
  }
  let result = documentSettings.get(resource);
  if (!result) {
    result = connection.workspace.getConfiguration({
      scopeUri: resource,
      section: 'fuse'
    });
    documentSettings.set(resource, result);
  }
  return result;
}

// Only keep settings for open documents
documents.onDidClose(e => {
  documentSettings.delete(e.document.uri);
});

// The content of a text document has changed. This event is emitted
// when the text document first opened or when its content has changed.
documents.onDidChangeContent(change => {
  // Trigger diagnostics refresh - the diagnostics provider will handle validation
  validateDocumentAndGetDiagnostics(change.document);
});

connection.languages.diagnostics.on(async params => {
  const document = documents.get(params.textDocument.uri);
  if (document !== undefined) {
    return {
      kind: DocumentDiagnosticReportKind.Full,
      items: await validateDocumentAndGetDiagnostics(document)
    } satisfies DocumentDiagnosticReport;
  } else {
    return {
      kind: DocumentDiagnosticReportKind.Full,
      items: []
    } satisfies DocumentDiagnosticReport;
  }
});

async function validateDocumentAndGetDiagnostics(
  textDocument: TextDocument
): Promise<Diagnostic[]> {
  const text = textDocument.getText();
  const diagnostics: Diagnostic[] = [];
  
  // Get settings for this document
  const settings = await getDocumentSettings(textDocument.uri);

  // Check line length to prevent performance issues (if limit is set)
  if (settings.maxLineLength > 0) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > settings.maxLineLength) {
        diagnostics.push({
          severity: DiagnosticSeverity.Warning,
          range: {
            start: { line: i, character: settings.maxLineLength },
            end: { line: i, character: line.length }
          },
          message: `Line ${i + 1} is too long (${line.length} characters). Maximum line length is ${settings.maxLineLength} characters. This may affect parsing performance.`,
          source: 'fuse'
        });
      }
    }
  }

  try {
    const parser = new Parser(new Lexer(text));
    const ast = parser.parse();

    // Get program info and compile
    const programInfo = getProgramInfo(ast);

    // Merge with builtin namespaces (Sb3Namespaces)

    const namespaces = (programInfo.namespaces = mergeNamespaces(
      new Map(Sb3Namespaces),
      programInfo.namespaces
    ));

    const variables = new Map<string, Variable>();
    for (const [name, [variable, _value]] of programInfo.variables) {
      variables.set(name, variable);
    }
    const globalScope = new Scope(variables);
    const funcs = Compiler.getFunctions(globalScope, ast);
    const compiler = new Compiler(globalScope, funcs, namespaces);
    compiler.parse(ast);

    // Store AST and compilation info for later use
    documentASTs.set(textDocument.uri, ast);
    documentCompilationInfo.set(textDocument.uri, {
      ast,
      variables,
      funcs,
      namespaces
    });
  } catch (error) {
    if (error instanceof ErrorList) {
      // Handle ErrorList containing multiple errors
      for (const err of error.errors) {
        let diagnostic: Diagnostic;
        if (err instanceof LexerError) {
          diagnostic = {
            severity: DiagnosticSeverity.Error,
            range: {
              start: { line: err.line - 1, character: err.column - 1 },
              end: { line: err.line - 1, character: err.column + 1 }
            },
            message: `${err.message}`,
            source: 'fuse'
          };
        } else if (err instanceof ParserError) {
          diagnostic = {
            severity: DiagnosticSeverity.Error,
            range: {
              start: { line: err.line - 1, character: err.column - 1 },
              end: { line: err.line - 1, character: err.column + 1 }
            },
            message: `${err.message}`,
            source: 'fuse'
          };
        } else if (err instanceof CompilerError) {
          diagnostic = {
            severity: DiagnosticSeverity.Error,
            range: {
              start: { line: err.line - 1, character: err.column - 1 },
              end: { line: err.line - 1, character: err.column + 1 }
            },
            message: `${err.message}`,
            source: 'fuse'
          };
        } else {
          continue;
        }
        diagnostics.push(diagnostic);
      }
    } else if (error instanceof Error) {
      const diagnostic: Diagnostic = {
        severity: DiagnosticSeverity.Error,
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 }
        },
        message: `${error.message}`,
        source: 'fuse'
      };
      diagnostics.push(diagnostic);
    }
  }

  return diagnostics;
}

const fuseTypeKeywords = new Set(['any', 'void', 'bool']);

// Semantic Tokens Support
connection.languages.semanticTokens.on(async (params: SemanticTokensParams) => {
  connection.console.log(
    '📝 Semantic tokens requested for: ' + params.textDocument.uri
  );
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return { data: [] };
  }

  const text = document.getText();
  
  const builder = new SemanticTokensBuilder();

  // Get function names and namespace names from AST and compilation info
  const functionNames = new Set<string>();
  const namespaceNames = new Set<string>();
  const ast = documentASTs.get(params.textDocument.uri);
  if (ast && ast.type === 'Program') {
    const program = ast as Program;
    for (let statement of program.body) {
      statement = extractStatement(statement);
      if (statement.type === 'FunctionDeclaration') {
        const funcDecl = statement as FunctionDeclaration;
        if (funcDecl.name && funcDecl.name.name) {
          functionNames.add(funcDecl.name.name);
        }
      }
    }
  }

  // Get namespace names from compilation info
  const compilationInfo = documentCompilationInfo.get(params.textDocument.uri);
  if (compilationInfo) {
    for (const namespaceName of compilationInfo.namespaces.keys()) {
      namespaceNames.add(namespaceName);
    }
  }

  try {
    const lexer = new Lexer(text);
    const tokens: Token[] = [];
    
    // Collect all tokens from lexer
    try {
      while (true) {
        const token = lexer.next();
        if (!token) break;
        tokens.push(token);
      }
    } catch (e) {
      // Lexer reached end of input
    }

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      let tokenType = 'variable'; // default
      let tokenModifiers: string[] = [];

      switch (token.type) {
        case TokenType.Keyword:
          tokenType = 'keyword';
          break;
        case TokenType.String:
          tokenType = 'string';
          break;
        case TokenType.Number:
          tokenType = 'number';
          break;
        case TokenType.Comment:
          tokenType = 'comment';
          break;
        case TokenType.Operator:
          tokenType = 'operator';
          break;
        case TokenType.Identifier:
          // Check if identifier is actually a keyword or type keyword
          if (fuseTypeKeywords.has(token.value)) {
            tokenType = 'keyword';
          } else if (functionNames.has(token.value)) {
            // Mark function names as 'function' type
            tokenType = 'function';
          } else if (namespaceNames.has(token.value)) {
            // Mark namespace names as constant (property + readonly)
            tokenType = 'property';
            tokenModifiers = ['readonly'];
          } else {
            // Check if this is a namespace member (preceded by namespace.)
            // Look for pattern: identifier . identifier (where current token is the last identifier)
            let isNamespaceMember = false;

            if (i >= 2) {
              // Check immediately preceding tokens
              const prevToken = tokens[i - 1];
              const prevPrevToken = tokens[i - 2];

              if (
                prevToken.type === TokenType.Operator &&
                prevToken.value === '.' &&
                prevPrevToken.type === TokenType.Identifier
              ) {
                const namespaceName = prevPrevToken.value;
                const memberName = token.value;

                // Check if this namespace exists and has this member
                if (
                  compilationInfo &&
                  compilationInfo.namespaces.has(namespaceName)
                ) {
                  const namespace =
                    compilationInfo.namespaces.get(namespaceName)!;
                  if (namespace.has(memberName)) {
                    tokenType = 'function';
                    isNamespaceMember = true;
                  }
                }
              }
            }

            if (!isNamespaceMember) {
              tokenType = 'variable';
            }
          }
          break;
        case TokenType.Punctuation:
          tokenType = 'operator';
          break;
      }

      // Push token (line is 0-indexed in LSP but 1-indexed in Lexer)
      builder.push(
        token.line - 1,
        token.column - 1,
        token.value.length,
        encodeTokenType(tokenType),
        encodeTokenModifiers(tokenModifiers)
      );
    }
  } catch (error) {
    // If tokenization fails, return empty
  }

  return builder.build();
});

// Helper functions for semantic tokens
const tokenTypes = [
  'namespace',
  'type',
  'class',
  'enum',
  'interface',
  'struct',
  'typeParameter',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'function',
  'method',
  'macro',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'regexp',
  'operator'
];

const tokenModifiers = [
  'declaration',
  'definition',
  'readonly',
  'static',
  'deprecated',
  'abstract',
  'async',
  'modification',
  'documentation',
  'defaultLibrary'
];

function encodeTokenType(type: string): number {
  const index = tokenTypes.indexOf(type);
  return index >= 0 ? index : 0;
}

function encodeTokenModifiers(modifiers: string[]): number {
  let result = 0;
  for (const modifier of modifiers) {
    const index = tokenModifiers.indexOf(modifier);
    if (index >= 0) {
      result |= 1 << index;
    }
  }
  return result;
}

// This handler provides the initial list of the completion items.
connection.onCompletion(
  async (textDocumentPosition: TextDocumentPositionParams): Promise<CompletionItem[]> => {
    const document = documents.get(textDocumentPosition.textDocument.uri);
    if (!document) {
      return [];
    }

    const text = document.getText();
    
    const offset = document.offsetAt(textDocumentPosition.position);

    // Check if we're inside a function call (in parameter position)
    let parenCount = 0;
    let insideFunctionCall = false;
    let funcCallStart = -1;
    let currentParamIndex = 0;

    for (let i = offset - 1; i >= 0; i--) {
      const char = text[i];
      if (char === ')') {
        parenCount++;
      } else if (char === '(') {
        if (parenCount === 0) {
          insideFunctionCall = true;
          funcCallStart = i;
          break;
        }
        parenCount--;
      } else if (char === ',' && parenCount === 0) {
        currentParamIndex++;
      }
    }

    // If we're inside a function call, check if it's a namespace member call
    if (insideFunctionCall && funcCallStart > 0) {
      // Find function name before the parenthesis
      let funcNameEnd = funcCallStart;
      let funcNameStart = funcNameEnd - 1;
      while (funcNameStart >= 0 && /[a-zA-Z0-9_]/.test(text[funcNameStart])) {
        funcNameStart--;
      }
      funcNameStart++;
      const funcName = text.substring(funcNameStart, funcNameEnd);

      // Check if this is a namespace member call
      let dotPos = funcNameStart - 1;
      while (dotPos >= 0 && /\s/.test(text[dotPos])) {
        dotPos--;
      }

      if (dotPos >= 0 && text[dotPos] === '.') {
        // Find namespace name
        let nsEnd = dotPos - 1;
        while (nsEnd >= 0 && /\s/.test(text[nsEnd])) {
          nsEnd--;
        }
        let nsStart = nsEnd;
        while (nsStart > 0 && /[a-zA-Z0-9_]/.test(text[nsStart - 1])) {
          nsStart--;
        }
        const namespaceName = text.substring(nsStart, nsEnd + 1);

        // Get the namespace member and check current parameter
        const compilationInfo = documentCompilationInfo.get(
          textDocumentPosition.textDocument.uri
        );
        if (compilationInfo && compilationInfo.namespaces.has(namespaceName)) {
          const namespace = compilationInfo.namespaces.get(namespaceName)!;
          if (namespace.has(funcName)) {
            const entry = namespace.get(funcName)!;

            // Find the current parameter (skip substack params)
            if (entry.args) {
              const nonSubstackArgs = entry.args.filter(
                arg => arg.type !== 'substack'
              );
              if (currentParamIndex < nonSubstackArgs.length) {
                const currentParam = nonSubstackArgs[currentParamIndex];

                // Check if this parameter is a field with menu
                if (currentParam.type === 'field' && currentParam.menu) {
                  // Return menu options as string completions
                  const menuOptions = currentParam.menu as Record<
                    string,
                    string
                  >;
                  const menuCompletions: CompletionItem[] = [];
                  let dataCounter = 20000;

                  for (const [label, translated] of Object.entries(
                    menuOptions
                  )) {
                    menuCompletions.push({
                      label: label,
                      kind: CompletionItemKind.EnumMember,
                      detail: `${translated}`,
                      insertText: `"${label}"`,
                      data: dataCounter++
                    });
                  }

                  return menuCompletions;
                }
              }
            }
          }
        }
      }

      // If inside any function call (not necessarily namespace member),
      // return variables and functions with non-void return type, no keywords or namespaces
      const completionItems: CompletionItem[] = [];
      const ast = documentASTs.get(textDocumentPosition.textDocument.uri);
      if (ast && ast.type === 'Program') {
        const program = ast as Program;
        let dataCounter = 100;

        for (let statement of program.body) {
          statement = extractStatement(statement);

          if (statement.type === 'FunctionDeclaration') {
            const funcDecl = statement as FunctionDeclaration;
            // Only show functions with non-void return type
            if (
              funcDecl.name &&
              funcDecl.name.name &&
              funcDecl.returnType &&
              funcDecl.returnType.name !== 'void'
            ) {
              const funcName = funcDecl.name.name;
              let signature = `${funcName}(`;
              if (funcDecl.parameters && funcDecl.parameters.length > 0) {
                signature += funcDecl.parameters
                  .map(p => `${p.name.name}: ${p.type?.name || 'any'}`)
                  .join(', ');
              }
              signature += ')';
              if (funcDecl.returnType) {
                signature += ` ${funcDecl.once ? 'once ' : ''}-> ${
                  funcDecl.returnType.name
                }`;
              }

              completionItems.push({
                label: funcName,
                kind: CompletionItemKind.Function,
                detail: signature,
                sortText: '1_' + funcName,
                data: dataCounter++
              });
            }
          } else if (statement.type === 'VariableDeclaration') {
            const varDecl = statement as VariableDeclaration;
            if (varDecl.name) {
              completionItems.push({
                label: varDecl.name,
                kind: varDecl.isGlobal
                  ? CompletionItemKind.Constant
                  : CompletionItemKind.Variable,
                detail: varDecl.isGlobal ? 'global variable' : 'local variable',
                sortText: '2_' + varDecl.name,
                data: dataCounter++
              });
            }
          }
        }
      }

      return completionItems;
    }

    // Check if we're completing after a dot (namespace member completion)
    let beforeCursor = offset - 1;
    // Skip backwards to find non-whitespace or identifier characters
    while (beforeCursor >= 0 && /[a-zA-Z0-9_\s]/.test(text[beforeCursor])) {
      if (/[a-zA-Z0-9_]/.test(text[beforeCursor])) {
        break;
      }
      beforeCursor--;
    }

    // Check if we found a dot
    if (beforeCursor >= 0 && text[beforeCursor] === '.') {
      // Find the namespace name before the dot
      let nsEnd = beforeCursor - 1;
      while (nsEnd >= 0 && /\s/.test(text[nsEnd])) {
        nsEnd--;
      }

      let nsStart = nsEnd;
      while (nsStart > 0 && /[a-zA-Z0-9_]/.test(text[nsStart - 1])) {
        nsStart--;
      }

      const namespaceName = text.substring(nsStart, nsEnd + 1);

      // Get namespace members
      const compilationInfo = documentCompilationInfo.get(
        textDocumentPosition.textDocument.uri
      );
      if (compilationInfo && compilationInfo.namespaces.has(namespaceName)) {
        const namespace = compilationInfo.namespaces.get(namespaceName)!;
        const namespaceCompletions: CompletionItem[] = [];
        let dataCounter = 10000; // Start from 10000 for namespace members

        for (const [memberName, entry] of namespace) {
          // Build member signature
          let signature = `${memberName}(`;
          if (entry.args && entry.args.length > 0) {
            const params = entry.args
              .filter(arg => arg.type !== 'substack')
              .map(arg => `${arg.name}: ${arg.type}`);
            signature += params.join(', ');
          }
          signature += ')';

          const hasSubstack = entry.args?.some(arg => arg.type === 'substack');
          if (hasSubstack) {
            signature += ' { ... }';
          } else {
            const returnType = entry.type;
            signature += ` -> ${returnType}`;
          }

          namespaceCompletions.push({
            label: memberName,
            kind: CompletionItemKind.Function,
            detail: `(namespace ${namespaceName}) ${signature}`,
            sortText: '1_' + memberName,
            data: dataCounter++
          });
        }

        // Return ONLY namespace members, no keywords or other items
        return namespaceCompletions;
      }
    }

    // Regular completion (not after a dot)
    const completionItems: CompletionItem[] = [
      {
        label: 'fn',
        kind: CompletionItemKind.Keyword,
        sortText: '4_fn',
        data: 1
      },
      {
        label: 'let',
        kind: CompletionItemKind.Keyword,
        sortText: '4_let',
        data: 2
      },
      {
        label: 'global',
        kind: CompletionItemKind.Keyword,
        sortText: '4_global',
        data: 3
      },
      {
        label: 'if',
        kind: CompletionItemKind.Keyword,
        sortText: '4_if',
        data: 4
      },
      {
        label: 'else',
        kind: CompletionItemKind.Keyword,
        sortText: '4_else',
        data: 5
      },
      {
        label: 'while',
        kind: CompletionItemKind.Keyword,
        sortText: '4_while',
        data: 6
      },
      {
        label: 'for',
        kind: CompletionItemKind.Keyword,
        sortText: '4_for',
        data: 7
      },
      {
        label: 'return',
        kind: CompletionItemKind.Keyword,
        sortText: '4_return',
        data: 8
      },
      {
        label: 'namespace',
        kind: CompletionItemKind.Keyword,
        sortText: '4_namespace',
        data: 9
      },
      {
        label: 'loop',
        kind: CompletionItemKind.Keyword,
        sortText: '4_loop',
        data: 10
      },
      {
        label: 'once',
        kind: CompletionItemKind.Keyword,
        sortText: '4_once',
        data: 11
      },
      {
        label: 'any',
        kind: CompletionItemKind.Keyword,
        sortText: '4_any',
        data: 12
      },
      {
        label: 'void',
        kind: CompletionItemKind.Keyword,
        sortText: '4_void',
        data: 13
      },
      {
        label: 'bool',
        kind: CompletionItemKind.Keyword,
        sortText: '4_bool',
        data: 14
      }
    ];

    // Add namespaces from compilation info
    const compilationInfo = documentCompilationInfo.get(
      textDocumentPosition.textDocument.uri
    );
    let dataCounter = 100; // Start from 100 for dynamic items

    if (compilationInfo) {
      for (const namespaceName of compilationInfo.namespaces.keys()) {
        completionItems.push({
          label: namespaceName,
          kind: CompletionItemKind.Module,
          detail: `namespace ${namespaceName}`,
          sortText: '3_' + namespaceName,
          data: dataCounter++
        });
      }
    }

    // Add functions and variables from the current document
    const ast = documentASTs.get(textDocumentPosition.textDocument.uri);
    if (ast && ast.type === 'Program') {
      const program = ast as Program;

      for (let statement of program.body) {
        statement = extractStatement(statement);

        if (statement.type === 'FunctionDeclaration') {
          const funcDecl = statement as FunctionDeclaration;
          if (funcDecl.name && funcDecl.name.name) {
            const funcName = funcDecl.name.name;
            // Build function signature
            let signature = `${funcName}(`;
            if (funcDecl.parameters && funcDecl.parameters.length > 0) {
              signature += funcDecl.parameters
                .map(p => `${p.name.name}: ${p.type?.name || 'any'}`)
                .join(', ');
            }
            signature += ')';
            if (funcDecl.returnType) {
              signature += ` ${funcDecl.once ? 'once ' : ''}-> ${
                funcDecl.returnType.name
              }`;
            }

            completionItems.push({
              label: funcName,
              kind: CompletionItemKind.Function,
              detail: signature,
              sortText: '1_' + funcName,
              data: dataCounter++
            });
          }
        } else if (statement.type === 'VariableDeclaration') {
          const varDecl = statement as VariableDeclaration;
          if (varDecl.name) {
            completionItems.push({
              label: varDecl.name,
              kind: varDecl.isGlobal
                ? CompletionItemKind.Constant
                : CompletionItemKind.Variable,
              detail: varDecl.isGlobal ? 'global variable' : 'local variable',
              sortText: '2_' + varDecl.name,
              data: dataCounter++
            });
          }
        }
      }
    }

    return completionItems;
  }
);

// This handler resolves additional information for the item selected in
// the completion list.
connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
  switch (item.data) {
    case 1:
      item.detail = 'fn keyword';
      item.documentation = 'Declares a function in FUSE';
      break;
    case 2:
      item.detail = 'let keyword';
      item.documentation = 'Declares a local variable';
      break;
    case 3:
      item.detail = 'global keyword';
      item.documentation = 'Declares a global variable';
      break;
    case 4:
      item.detail = 'if keyword';
      item.documentation = 'Conditional statement';
      break;
    case 5:
      item.detail = 'else keyword';
      item.documentation = 'Else branch of conditional';
      break;
    case 6:
      item.detail = 'while keyword';
      item.documentation = 'While loop';
      break;
    case 7:
      item.detail = 'for keyword';
      item.documentation = 'For loop';
      break;
    case 8:
      item.detail = 'return keyword';
      item.documentation = 'Return from function';
      break;
    case 9:
      item.detail = 'namespace keyword';
      item.documentation = 'Namespace declaration';
      break;
    case 10:
      item.detail = 'loop keyword';
      item.documentation = 'Infinite loop';
      break;
    case 11:
      item.detail = 'once keyword';
      item.documentation = 'Function modifier: execute only once';
      break;
    case 13:
      item.detail = 'any type';
      item.documentation = 'Any type (dynamic)';
      break;
    case 14:
      item.detail = 'void type';
      item.documentation = 'Void return type';
      break;
    case 15:
      item.detail = 'bool type';
      item.documentation = 'Boolean type';
      break;
    case 16:
      item.detail = 'number type';
      item.documentation = 'Number type';
      break;
    case 17:
      item.detail = 'string type';
      item.documentation = 'String type';
      break;
  }
  return item;
});

// Document symbols provider - shows outline/structure of the document
connection.onDocumentSymbol(params => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return [];
  }

  const ast = documentASTs.get(params.textDocument.uri);
  if (!ast || ast.type !== 'Program') {
    return [];
  }

  const program = ast as Program;
  const symbols: SymbolInformation[] = [];

  // Extract functions and variables from the AST
  for (let statement of program.body) {
    // Handle DecoratorStatement
    statement = extractStatement(statement);

    if (statement.type === 'FunctionDeclaration') {
      const funcDecl = statement as FunctionDeclaration;
      // Check if name exists and has required properties
      if (!funcDecl.name || !funcDecl.name.name) {
        continue;
      }

      const funcName = funcDecl.name.name;
      const funcLine = funcDecl.name.line || funcDecl.line || 1;
      const funcColumn = funcDecl.name.column || funcDecl.column || 1;

      symbols.push({
        name: funcName,
        kind: SymbolKind.Function,
        location: Location.create(
          params.textDocument.uri,
          Range.create(
            Position.create(funcLine - 1, funcColumn - 1),
            Position.create(funcLine - 1, funcColumn - 1 + funcName.length)
          )
        )
      });

      // Add parameters as symbols
      if (funcDecl.parameters && Array.isArray(funcDecl.parameters)) {
        for (const param of funcDecl.parameters) {
          if (!param.name || !param.name.name) {
            continue;
          }

          const paramName = param.name.name;
          const paramLine = param.name.line || funcLine;
          const paramColumn = param.name.column || funcColumn;

          symbols.push({
            name: paramName,
            kind: SymbolKind.Variable,
            location: Location.create(
              params.textDocument.uri,
              Range.create(
                Position.create(paramLine - 1, paramColumn - 1),
                Position.create(
                  paramLine - 1,
                  paramColumn - 1 + paramName.length
                )
              )
            ),
            containerName: funcName
          });
        }
      }
    } else if (statement.type === 'VariableDeclaration') {
      const varDecl = statement as VariableDeclaration;
      if (!varDecl.name) {
        continue;
      }

      const varName = varDecl.name;
      const varLine = varDecl.line || 1;
      const varColumn = varDecl.column || 1;

      symbols.push({
        name: varName,
        kind: varDecl.isGlobal ? SymbolKind.Constant : SymbolKind.Variable,
        location: Location.create(
          params.textDocument.uri,
          Range.create(
            Position.create(varLine - 1, varColumn - 1),
            Position.create(varLine - 1, varColumn - 1 + varName.length)
          )
        )
      });
    }
  }

  return symbols;
});

// Definition provider - go to definition
connection.onDefinition(async params => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return null;
  }
  
  const text = document.getText();

  const ast = documentASTs.get(params.textDocument.uri);
  if (!ast || ast.type !== 'Program') {
    return null;
  }

  const program = ast as Program;

  // Get word at cursor position
  const offset = document.offsetAt(params.position);

  // Find word boundaries
  let start = offset;
  let end = offset;
  while (start > 0 && /[a-zA-Z0-9_]/.test(text[start - 1])) {
    start--;
  }
  while (end < text.length && /[a-zA-Z0-9_]/.test(text[end])) {
    end++;
  }
  const word = text.substring(start, end);

  if (!word) {
    return null;
  }

  // Search for definition in AST
  for (let statement of program.body) {
    // Handle DecoratorStatement
    statement = extractStatement(statement);

    if (statement.type === 'FunctionDeclaration') {
      const funcDecl = statement as FunctionDeclaration;
      if (funcDecl.name && funcDecl.name.name === word) {
        const funcLine = funcDecl.name.line || funcDecl.line || 1;
        const funcColumn = funcDecl.name.column || funcDecl.column || 1;
        return Location.create(
          params.textDocument.uri,
          Range.create(
            Position.create(funcLine - 1, funcColumn - 1),
            Position.create(
              funcLine - 1,
              funcColumn - 1 + funcDecl.name.name.length
            )
          )
        );
      }

      // Check parameters
      if (funcDecl.parameters && Array.isArray(funcDecl.parameters)) {
        for (const param of funcDecl.parameters) {
          if (param.name && param.name.name === word) {
            const paramLine = param.name.line || 1;
            const paramColumn = param.name.column || 1;
            return Location.create(
              params.textDocument.uri,
              Range.create(
                Position.create(paramLine - 1, paramColumn - 1),
                Position.create(
                  paramLine - 1,
                  paramColumn - 1 + param.name.name.length
                )
              )
            );
          }
        }
      }
    } else if (statement.type === 'VariableDeclaration') {
      const varDecl = statement as VariableDeclaration;
      if (varDecl.name === word) {
        const varLine = varDecl.line || 1;
        const varColumn = varDecl.column || 1;
        return Location.create(
          params.textDocument.uri,
          Range.create(
            Position.create(varLine - 1, varColumn - 1),
            Position.create(varLine - 1, varColumn - 1 + varDecl.name.length)
          )
        );
      }
    }
  }

  return null;
});

// Hover provider - show definition on hover
connection.onHover(async params => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return null;
  }
  
  const text = document.getText();

  const ast = documentASTs.get(params.textDocument.uri);
  if (!ast || ast.type !== 'Program') {
    return null;
  }

  const program = ast as Program;

  // Get word at cursor position
  const offset = document.offsetAt(params.position);

  // First, find the word at cursor position
  let wordStart = offset;
  let wordEnd = offset;
  while (wordStart > 0 && /[a-zA-Z0-9_]/.test(text[wordStart - 1])) {
    wordStart--;
  }
  while (wordEnd < text.length && /[a-zA-Z0-9_]/.test(text[wordEnd])) {
    wordEnd++;
  }
  const word = text.substring(wordStart, wordEnd);

  if (!word) {
    return null;
  }

  const compilationInfo = documentCompilationInfo.get(params.textDocument.uri);

  // Check if word is followed by a dot (namespace case)
  // Skip whitespace after word
  let charAfterWord = wordEnd;
  while (charAfterWord < text.length && /\s/.test(text[charAfterWord])) {
    charAfterWord++;
  }

  if (charAfterWord < text.length && text[charAfterWord] === '.') {
    // This might be a namespace, check if it exists
    if (compilationInfo && compilationInfo.namespaces.has(word)) {
      const hover: Hover = {
        contents: {
          kind: MarkupKind.Markdown,
          value: `\`\`\`fuse\nnamespace ${word}\n\`\`\``
        }
      };
      return hover;
    }
  }

  // Check if word is preceded by a dot (member case)
  // Skip whitespace before word
  let charBeforeWord = wordStart - 1;
  while (charBeforeWord >= 0 && /\s/.test(text[charBeforeWord])) {
    charBeforeWord--;
  }

  if (charBeforeWord >= 0 && text[charBeforeWord] === '.') {
    // Find the namespace name before the dot
    let nsEnd = charBeforeWord - 1;
    while (nsEnd >= 0 && /\s/.test(text[nsEnd])) {
      nsEnd--;
    }

    let nsStart = nsEnd;
    while (nsStart > 0 && /[a-zA-Z0-9_]/.test(text[nsStart - 1])) {
      nsStart--;
    }

    const namespaceName = text.substring(nsStart, nsEnd + 1);

    if (compilationInfo && compilationInfo.namespaces.has(namespaceName)) {
      const namespace = compilationInfo.namespaces.get(namespaceName)!;
      if (namespace.has(word)) {
        const entry = namespace.get(word)!;

        // Build signature based on entry type and args
        let signature = `fn ${word}(`;

        // Add parameters
        if (entry.args && entry.args.length > 0) {
          const params = entry.args
            .filter(arg => arg.type !== 'substack')
            .map(arg => `${arg.name}: ${arg.type}`);
          signature += params.join(', ');
        }

        signature += ')';

        // Add return type or body for substack
        const hasSubstack = entry.args?.some(arg => arg.type === 'substack');
        if (hasSubstack) {
          signature += ' { ... }';
        } else {
          const returnType = entry.type;
          signature += ` -> ${returnType}`;
        }

        const hover: Hover = {
          contents: {
            kind: MarkupKind.Markdown,
            value: `\`\`\`fuse\n(namespace ${namespaceName}) ${signature}\n\`\`\``
          }
        };
        return hover;
      }
    }
  }

  // If not a namespace member, search for definition in AST
  // (word is already defined above)

  // Search for definition in AST
  for (let statement of program.body) {
    // Handle DecoratorStatement
    statement = extractStatement(statement);

    if (statement.type === 'FunctionDeclaration') {
      const funcDecl = statement as FunctionDeclaration;
      if (funcDecl.name && funcDecl.name.name === word) {
        // Build function signature
        let signature = `fn ${funcDecl.name.name}(`;
        if (funcDecl.parameters && funcDecl.parameters.length > 0) {
          signature += funcDecl.parameters
            .map(p => `${p.name.name}: ${p.type?.name || 'any'}`)
            .join(', ');
        }
        signature += ')';
        if (funcDecl.returnType) {
          signature += ` ${funcDecl.once ? 'once ' : ''}-> ${
            funcDecl.returnType.name
          }`;
        }

        const hover: Hover = {
          contents: {
            kind: MarkupKind.Markdown,
            value: `\`\`\`fuse\n${signature}\n\`\`\``
          }
        };
        return hover;
      }

      // Check parameters
      if (funcDecl.parameters && Array.isArray(funcDecl.parameters)) {
        for (const param of funcDecl.parameters) {
          if (param.name && param.name.name === word) {
            const paramType = param.type?.name || 'any';
            const hover: Hover = {
              contents: {
                kind: MarkupKind.Markdown,
                value: `\`\`\`fuse\n(parameter) ${param.name.name}: ${paramType}\n\`\`\``
              }
            };
            return hover;
          }
        }
      }
    } else if (statement.type === 'VariableDeclaration') {
      const varDecl = statement as VariableDeclaration;
      if (varDecl.name === word) {
        const varKind = varDecl.isGlobal ? 'global' : 'let';
        const hover: Hover = {
          contents: {
            kind: MarkupKind.Markdown,
            value: `\`\`\`fuse\n${varKind} ${varDecl.name}\n\`\`\``
          }
        };
        return hover;
      }
    }
  }

  return null;
});

// Signature help provider - parameter hints when calling functions
connection.onSignatureHelp(async params => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return null;
  }
  
  const text = document.getText();

  const ast = documentASTs.get(params.textDocument.uri);
  if (!ast || ast.type !== 'Program') {
    return null;
  }

  const program = ast as Program;

  // Get text up to cursor
  const offset = document.offsetAt(params.position);
  const textBeforeCursor = text.substring(0, offset);

  // Find the function call by looking backwards for opening parenthesis
  let parenCount = 0;
  let commaCount = 0;
  let funcNameEnd = -1;

  for (let i = offset - 1; i >= 0; i--) {
    const char = textBeforeCursor[i];

    if (char === ')') {
      parenCount++;
    } else if (char === '(') {
      if (parenCount === 0) {
        funcNameEnd = i;
        break;
      }
      parenCount--;
    } else if (char === ',' && parenCount === 0) {
      commaCount++;
    }
  }

  if (funcNameEnd === -1) {
    return null;
  }

  // Find function name before the parenthesis
  let funcNameStart = funcNameEnd - 1;
  while (
    funcNameStart >= 0 &&
    /[a-zA-Z0-9_]/.test(textBeforeCursor[funcNameStart])
  ) {
    funcNameStart--;
  }
  funcNameStart++;

  const funcName = textBeforeCursor.substring(funcNameStart, funcNameEnd);

  if (!funcName) {
    return null;
  }

  // Check if this is a namespace member call (namespace.member)
  // Look before funcNameStart for a dot and namespace name
  let dotPos = funcNameStart - 1;
  while (dotPos >= 0 && /\s/.test(textBeforeCursor[dotPos])) {
    dotPos--;
  }

  if (dotPos >= 0 && textBeforeCursor[dotPos] === '.') {
    // Find namespace name before the dot
    let nsEnd = dotPos - 1;
    while (nsEnd >= 0 && /\s/.test(textBeforeCursor[nsEnd])) {
      nsEnd--;
    }

    let nsStart = nsEnd;
    while (nsStart > 0 && /[a-zA-Z0-9_]/.test(textBeforeCursor[nsStart - 1])) {
      nsStart--;
    }

    const namespaceName = textBeforeCursor.substring(nsStart, nsEnd + 1);

    if (namespaceName) {
      // Try to find namespace member
      const compilationInfo = documentCompilationInfo.get(
        params.textDocument.uri
      );
      if (compilationInfo && compilationInfo.namespaces.has(namespaceName)) {
        const namespace = compilationInfo.namespaces.get(namespaceName)!;
        if (namespace.has(funcName)) {
          const entry = namespace.get(funcName)!;

          // Build signature information for namespace member
          const parameters: ParameterInformation[] = [];
          let label = `${namespaceName}.${funcName}(`;

          if (entry.args && entry.args.length > 0) {
            let firstParam = true;
            for (const arg of entry.args) {
              // Skip substack parameters in the parameter list
              if (arg.type === 'substack') {
                continue;
              }

              const paramLabel = `${arg.name}: ${arg.type}`;
              if (!firstParam) {
                label += ', ';
              }
              label += paramLabel;
              parameters.push({
                label: paramLabel
              });
              firstParam = false;
            }
          }

          label += ')';

          // Add return type or body indicator
          const hasSubstack = entry.args?.some(arg => arg.type === 'substack');
          if (hasSubstack) {
            label += ' { ... }';
          } else {
            const returnType = entry.type;
            label += ` -> ${returnType}`;
          }

          const signatureHelp: SignatureHelp = {
            signatures: [
              {
                label: label,
                parameters: parameters,
                documentation: `(namespace ${namespaceName})`
              }
            ],
            activeSignature: 0,
            activeParameter: Math.min(commaCount, parameters.length - 1)
          };

          return signatureHelp;
        }
      }
    }
  }

  // Find function declaration in local AST
  for (let statement of program.body) {
    // Handle DecoratorStatement
    statement = extractStatement(statement);

    if (statement.type === 'FunctionDeclaration') {
      const funcDecl = statement as FunctionDeclaration;
      if (funcDecl.name && funcDecl.name.name === funcName) {
        // Build signature information
        const parameters: ParameterInformation[] = [];
        let label = `${funcName}(`;

        if (funcDecl.parameters && Array.isArray(funcDecl.parameters)) {
          for (let i = 0; i < funcDecl.parameters.length; i++) {
            const param = funcDecl.parameters[i];
            if (!param.name || !param.name.name) {
              continue;
            }
            const paramLabel = `${param.name.name}: ${
              param.type?.name || 'any'
            }`;
            if (i > 0 && parameters.length > 0) {
              label += ', ';
            }
            label += paramLabel;
            parameters.push({
              label: paramLabel
            });
          }
        }

        label += `)`;
        if (funcDecl.returnType && funcDecl.returnType.name) {
          label += ` ${funcDecl.once ? 'once ' : ''}-> ${
            funcDecl.returnType.name
          }`;
        }

        const signatureHelp: SignatureHelp = {
          signatures: [
            {
              label: label,
              parameters: parameters
            }
          ],
          activeSignature: 0,
          activeParameter: Math.min(commaCount, parameters.length - 1)
        };

        return signatureHelp;
      }
    }
  }

  return null;
});

// References provider - find all references to a symbol
connection.onReferences(async params => {
  const document = documents.get(params.textDocument.uri);
  if (!document) {
    return null;
  }
  
  const text = document.getText();

  const ast = documentASTs.get(params.textDocument.uri);
  if (!ast || ast.type !== 'Program') {
    return null;
  }

  const program = ast as Program;
  const offset = document.offsetAt(params.position);

  // Find word at cursor position
  let start = offset;
  let end = offset;
  while (start > 0 && /[a-zA-Z0-9_]/.test(text[start - 1])) {
    start--;
  }
  while (end < text.length && /[a-zA-Z0-9_]/.test(text[end])) {
    end++;
  }
  const word = text.substring(start, end);

  if (!word) {
    return null;
  }

  const locations: Location[] = [];

  // Helper function to check if a position is a reference to the word
  const addLocationIfMatches = (line: number, column: number, name: string) => {
    if (name === word) {
      locations.push(
        Location.create(
          params.textDocument.uri,
          Range.create(
            Position.create(line - 1, column - 1),
            Position.create(line - 1, column - 1 + name.length)
          )
        )
      );
    }
  };

  // Search for all references in the AST
  for (let statement of program.body) {
    statement = extractStatement(statement);

    if (statement.type === 'FunctionDeclaration') {
      const funcDecl = statement as FunctionDeclaration;

      // Add function definition
      if (funcDecl.name && funcDecl.name.name) {
        addLocationIfMatches(
          funcDecl.name.line || funcDecl.line || 1,
          funcDecl.name.column || funcDecl.column || 1,
          funcDecl.name.name
        );
      }

      // Check parameters
      if (funcDecl.parameters) {
        for (const param of funcDecl.parameters) {
          if (param.name && param.name.name) {
            addLocationIfMatches(
              param.name.line || 1,
              param.name.column || 1,
              param.name.name
            );
          }
        }
      }

      // Search function body for references (simplified)
      // We would need to traverse the AST more deeply here
    } else if (statement.type === 'VariableDeclaration') {
      const varDecl = statement as VariableDeclaration;
      if (varDecl.name) {
        addLocationIfMatches(
          varDecl.line || 1,
          varDecl.column || 1,
          varDecl.name
        );
      }
    }
  }

  // Use lexer to find all identifier tokens matching the word
  // This is a simple approach that finds all textual occurrences
  try {
    const lexer = new Lexer(text);
    const tokens: Token[] = [];
    
    // Collect all tokens from lexer
    try {
      while (true) {
        const token = lexer.next();
        if (!token) break;
        tokens.push(token);
      }
    } catch (e) {
      // Lexer reached end of input
    }

    for (const token of tokens) {
      if (token.type === TokenType.Identifier && token.value === word) {
        // Only add if not already in locations (avoid duplicates from AST search)
        const alreadyExists = locations.some(
          loc =>
            loc.range.start.line === token.line - 1 &&
            loc.range.start.character === token.column - 1
        );

        if (!alreadyExists) {
          locations.push(
            Location.create(
              params.textDocument.uri,
              Range.create(
                Position.create(token.line - 1, token.column - 1),
                Position.create(
                  token.line - 1,
                  token.column - 1 + token.value.length
                )
              )
            )
          );
        }
      }
    }
  } catch (error) {
    // Ignore lexer errors
  }

  return locations.length > 0 ? locations : null;
});

// Make the text document manager listen on the connection
// for open, change and close text document events
documents.listen(connection);

// Listen on the connection
connection.listen();
console.log('🎧 FUSE Language Server is listening...');
