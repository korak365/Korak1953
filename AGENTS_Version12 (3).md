# Podcast Guest Lead Gen - Agent notes

Purpose
- Scrapes podcast episode pages and parses RSS feeds to discover guest appearances for PR and agency lead-gen workflows.

How it works
- Optionally parses RSS feeds to quickly discover episodes and guest name hints.
- Uses PlaywrightCrawler to open episode/aggregator pages and extract richer metadata and guest mentions.
- Performs heuristic guest-name extraction from titles, descriptions, and page text.
- Deduplicates by a hash signature stored in Key-Value store.

Important notes & legal
- Respect podcast platforms' Terms of Service and creators' content rights. Do not harvest or use private contact data unless it is explicitly public and you have the lawful basis.
- Use proxies and throttling in production; be mindful of rate limits.
- RSS parsing is the most stable and polite approach for episode metadata — prefer RSS when available.

Next improvements
- Replace heuristic guest extraction with an NLP entity-extraction model for better precision.
- Enrich guest leads with LinkedIn/website lookup (only when public and compliant).
- Add webhook notifications for newly discovered guests matching target criteria.
- Add configurable show/topic matching rules (keywords) and ranking/scoring of leads.

Run & deploy
- npm install
- apify run
- apify login
- apify push