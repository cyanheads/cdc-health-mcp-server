/**
 * @fileoverview Translate DuckDB diagnostics for a SELECT embedded in the reply-measuring SQL.
 * @module mcp-server/tools/definitions/dataframe-diagnostic
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';

/** A DuckDB location follows a blank line and ends with a caret underline. */
const LOCATION = /^LINE (\d+): ([^\n]*)\n( +)(\^+)$/;

/** Rebase the location of a measured SELECT that begins on line 2 of `statement`. */
export function callerSqlDiagnostic(error: McpError, sql: string, statement: string): McpError {
  const binderMessage = error.data?.binderMessage;
  const hasBinderDetail =
    typeof binderMessage === 'string' && error.message.endsWith(binderMessage);
  const detail = hasBinderDetail ? binderMessage : error.message;
  const locationStart = detail.lastIndexOf('\n\nLINE ');
  if (locationStart === -1) return error;

  const location = detail.slice(locationStart + 2);
  const diagnostic = location.replace(
    LOCATION,
    (_match, number: string, line: string, indent: string, underline: string) => {
      const callerLine = Number(number) - 1;
      if (callerLine < 1 || callerLine > sql.split('\n').length) {
        return 'SQL syntax error in the supplied SELECT.';
      }

      let summary = detail.slice(0, locationStart);
      /** DuckDB quotes through the end of the statement when a block comment never closes. */
      const suffix = statement.slice(statement.indexOf('\n') + 1 + sql.length);
      if (
        summary.includes('Parser Error: unterminated /* comment') &&
        summary.endsWith(`${suffix}"`)
      ) {
        summary = `${summary.slice(0, -suffix.length - 1)}"`;
      }
      const callerIndent = indent.slice(number.length - String(callerLine).length);
      return `${summary}\n\nLINE ${callerLine}: ${line}\n${callerIndent}${underline}`;
    },
  );
  if (diagnostic === location) return error;

  const message = hasBinderDetail
    ? `${error.message.slice(0, -binderMessage.length)}${diagnostic}`
    : diagnostic;
  const data = hasBinderDetail ? { ...error.data, binderMessage: diagnostic } : error.data;
  return new McpError(error.code, message, data, {
    cause: error,
    ...(error.literals && { literals: error.literals }),
  });
}
