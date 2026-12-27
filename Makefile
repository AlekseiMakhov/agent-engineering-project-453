.PHONY: setup start test lint format run

INPUT ?= var/run-input.json

setup:
	npm ci
start:
	@node --env-file-if-exists=.env src/main.ts
test:
	node --test 'tests/*.test.ts'
lint:
	npx tsc --noEmit
	npx oxlint .
	npx oxfmt --check .
format:
	npx oxfmt .
run:
	@node --env-file-if-exists=.env src/cli.ts --input $(INPUT) $(ARGS)
