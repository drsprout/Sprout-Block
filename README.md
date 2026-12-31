# UK TV ad lists

Blocks adverts on ITVX and other UK streaming services. GitHub checks for changes automatically, usually a few times a day. Its timer is not exact, so updates can take several hours.

| List | Use it with | What it does |
|---|---|---|
| `uk-tv-dns.txt` | AdGuard Home | Blocks advert servers for the whole network |
| `uk-tv-ads.txt` | AdGuard browser extension or app | Removes ITVX catch-up ad breaks. Tick **Trusted** when adding it, and keep the AdGuard Base filter on |

Adverts on live TV are part of the stream, so neither list can remove them.

## Changing the rules

Edit `rules/dns.txt` or `rules/custom.txt`. The two `uk-tv-*.txt` files are generated, so changes made there are lost.

If ITVX changes its player in a way that affects the rules, a `WARNING` line appears at the top of `uk-tv-ads.txt`.

## Licence

GPL-3.0. Includes rules from [AdGuard filters](https://github.com/AdguardTeam/AdguardFilters) and [HaGeZi's DNS blocklists](https://github.com/hagezi/dns-blocklists), both GPL-3.0.
