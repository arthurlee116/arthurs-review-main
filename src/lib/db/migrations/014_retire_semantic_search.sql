-- Semantic search is retired: drop stored vectors and any embed jobs still
-- queued. The jobs.type check constraint keeps 'search.embed' so old rows in
-- backups stay valid; nothing enqueues it any more.
-- The migration runner then rebuilds article_search with the porter tokenizer
-- (src/lib/db/fts.ts).
delete from jobs where type = 'search.embed';
drop table if exists article_embedding_chunks;
