/**
 * SQL identifier validation shared by drivers and row-mutation parsing.
 *
 * Allows Unicode letters/marks/numbers so Chinese and other localized table or
 * column names (common in domestic databases) work, while still rejecting
 * quotes, whitespace, control characters, statement separators and overlong names.
 * Callers always quote identifiers with the dialect-specific quote character.
 */
export const SQL_IDENT = /^[\p{L}\p{M}\p{N}_$#@]{1,128}$/u
