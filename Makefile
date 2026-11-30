SHELL := /usr/bin/env bash
PORT ?= 8080
BASE ?= http://127.0.0.1:$(PORT)

.PHONY: help install typecheck test start worker smoke backup restore reset status

help:
	@echo "make install     install dependencies"
	@echo "make typecheck   type check the server and the renderer"
	@echo "make test        run the node test suite"
	@echo "make start       serve the API and UI on 127.0.0.1:$(PORT)"
	@echo "make worker      run the durable job worker"
	@echo "make smoke       run one real production against $(BASE)"
	@echo "make backup DIR=<new-dir>               snapshot ./data with every blob"
	@echo "make restore FROM=<backup> TO=<empty-dir> verified restore into a fresh data dir"
	@echo "make reset       stop nothing; delete ./data for a clean instance"
	@echo "make status      print job and delivery counts from ./data"

install:
	npm install

typecheck:
	npm run typecheck

test:
	node --test apps/server/test/*.test.ts

start:
	node --env-file=.env apps/server/src/server.ts

worker:
	node --env-file=.env apps/server/src/worker.ts

smoke:
	node --env-file=.env scripts/smoke.mjs --base $(BASE) --timeout 10 --fix

backup:
	node --env-file=.env apps/server/src/backup-cli.ts create $(DIR)

restore:
	node --env-file=.env apps/server/src/backup-cli.ts restore $(FROM) $(TO)

reset:
	rm -rf ./data

status:
	node --env-file=.env -e "import('node:sqlite').then(({DatabaseSync})=>{const db=new DatabaseSync('data/db/nightcut.sqlite',{readOnly:true});for(const t of ['jobs','deliveries','attempts']) console.log(t, db.prepare('SELECT COUNT(*) n FROM '+t).get().n)})"
