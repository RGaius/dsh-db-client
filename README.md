# dsh-db-workbench

数据库工作台插件 for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/dsh)。连接 MySQL、PostgreSQL、Redis 等多种数据源，在 DSH 侧栏中直接浏览结构、编写 SQL 并管理数据。

A database workbench plugin for DeepSeek Harness: connect MySQL, PostgreSQL, Redis and other data sources, browse schema, write SQL and manage data — all inside the DSH sidebar.

![license](https://img.shields.io/badge/license-MIT-blue)

![空态引导 / Empty state](assets/screenshot-empty.png)

![SQL 控制台与可编辑结果网格 / SQL console & editable grid](assets/screenshot-grid.png)

![暗色模式 / Dark mode](assets/screenshot-dark.png)

## 功能特性 / Features

- **多数据源管理 / Multi-datasource** — MySQL · PostgreSQL · SQL Server · Oracle · 达梦 Dameng · DB2 · Redis；连接分组（开发 / 预发 / 生产环境标签）与凭据缓存 / connection groups with environment tags and credential cache
- **可视化表结构 / Schema browser** — 库、表、列、索引、DDL 一键查看 / browse databases, tables, columns, indexes and DDL
- **SQL 控制台 / SQL console** — CodeMirror 6 编辑器（语法高亮、自动补全）、事务（BEGIN/COMMIT/ROLLBACK）、遇错中断、自动提交开关 / CodeMirror 6 editor with highlighting and completion, transactions, halt-on-error, autocommit toggle
- **可编辑结果网格 / Editable result grid** — 双击单元格修改、增删行、保存回写（带主键校验）/ edit cells inline, insert/delete rows, save back with primary-key validation
- **Redis 浏览器 / Redis browser** — key 树、TTL、多种 value 类型查看编辑 / key tree, TTL and value editors
- **审计与限流 / Audit & limits** — SQL 审计日志、行数/超时/语句数限制 / audit log plus row, timeout and statement limits

## 安装 / Install

```sh
dsh plugin --profile <your-profile> add https://github.com/RGaius/dsh-db-client
```

或在 DSH 插件市场（dsh-market）搜索安装。/ Or install from the dsh-market plugin store.

## 开发 / Development

```sh
npm install
npm test        # vitest, ~190 tests
npm run build   # build lib/
npm run dev     # standalone server on :3000
```

## License

[MIT](./LICENSE)
