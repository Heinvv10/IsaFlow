# Independent review: mandatory release policy 3e8e10e7

Reviewed named commit `3e8e10e76ca1ed9f2e467eab0e50481350432e8d` and all 11 changed files, with supporting named reads of migration636, policy execution and permission attenuation. No confirmed blocking finding.

The loader obtains a real tenant-owned immutable policy identity, refuses missing/ambiguous/unsupported policy state, and retains optional rules. Mandatory admin approval matches even small releases; the policy marker is derived from the immutable table, not caller input. The new release scope is separately opted in for PAT/OAuth, maps to explicit current release approval authority, and does not reuse journal-post permission. Financial batch posting still requires posting authority, while dispatch uses release authority. Actual provider/dispatch and all-policy exposure integration are not implemented by this commit and were not inferred from its tests.

Author-reported evidence: 18 unit tests, two PostgreSQL policy tests, source typecheck/lint. Reviewer did not repeat PostgreSQL while another worker held the lease. Source inspection found the tests exercise persisted identity, tenant separation, fail-closed missing policy and permission/consent semantics. No claim of release execution acceptance.

Dependency cherry-picked into payment-release branch as `e8736e42`. The one consent-list conflict was resolved to the exact incoming list, preserving explicit write:assets and write:release opt-in. Root remains responsible for canonical/material dispatch and per-beneficiary aggregate exposure.
