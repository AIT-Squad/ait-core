<!-- @id:[TDD]-greeting -->

```yaml
target_file: "src/main.mjs"
```

## Node greeting entrypoint

Export `formatGreeting` from `src/main.mjs`. Default the name to `world`. When run directly, take the first positional argument and print the formatted line. Importing the module produces no output.

<!-- @id:[TDD]-greeting:TEST -->

```yaml
target_file: "tests/main.test.mjs"
```

## Greeting formatter unit test

Using `node:test`, assert that `formatGreeting()` returns `Hello, world!` and `formatGreeting("Ada")` returns `Hello, Ada!`.
