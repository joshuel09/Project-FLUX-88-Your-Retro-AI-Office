# T014 implementation plan

1. Add unit tests for bounded output parsing, allowed draft kinds, secret rejection, and untrusted feedback prompt construction.
2. Add PostgreSQL tests for mapped feedback context, source-bound artifact creation, duplicate provider delivery, retry, invalid cross-task references, and recovery through a fresh DB connection.
3. Add nullable source metadata and a unique source/kind constraint to task artifacts; generate the migration.
4. Implement feedback loading, prompt assembly, draft validation/persistence, and runner integration. Keep external execution out of this task.
5. Run focused API/worker/database checks, workspace checks, and the accessibility gate; review PR feedback and required CI before tracking completion.
