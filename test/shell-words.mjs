// The arguments a shell would make of a printed command: undoes `shellQuote`.
// A path is quoted when it has a space, and on Windows, where its backslashes are escaped too.
export const shellWords = command => [...command.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)]
  .map(([, quoted, bare]) => quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1'));
