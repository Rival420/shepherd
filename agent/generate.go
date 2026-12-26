// Package agent anchors go:generate for the schema codegen (D-009):
// TS + Go types are generated from schema/ — run `go generate ./...` or
// `npm run codegen` in server/; both invoke the same script.
package agent

//go:generate node ../scripts/codegen.mjs
