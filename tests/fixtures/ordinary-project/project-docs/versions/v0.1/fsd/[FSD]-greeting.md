<!-- @id:[FSD]-greeting -->

## Greeting module

The module formats a greeting and exposes it through the Node command-line entrypoint.

### 对外接口

<!-- @id:[FSD]-greeting:format -->

## Format and print a greeting

### 对外接口

`formatGreeting(name?: string): string` returns the greeting without a line ending. Running `node src/main.mjs [name]` prints the greeting followed by one line ending.

<!-- @id:[FSD]-greeting:TEST -->

```yaml
target_file: "tests/cli.test.mjs"
```

## Greeting module acceptance

When `node src/main.mjs Ada` runs, expect exit status 0 and a single output line, `Hello, Ada!`.

### 对外接口

