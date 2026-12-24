#include "../bootstrap/stage0/l.h"

#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include "source.h"

#define FUZZ_SEED UINT32_C(0x4c313146)
#define MAX_INPUT 65536u
#define MODEL_CASES 128u

typedef struct { const unsigned char *bytes; size_t size; } Seed;
static uint32_t random_state = FUZZ_SEED;
static size_t inputs, accepted, rejected, programs, executions;
static size_t graphs, valid_graphs, invalid_graphs;
static size_t lifecycle_programs;
static size_t shape_programs;
static size_t struct_programs;
static size_t enum_programs;
static size_t byte_programs;
static size_t string_programs;
static size_t io_programs;
static size_t global_array_programs, global_array_lifecycles;
static size_t io_array_programs, io_array_executions;
static size_t let_programs;
static size_t conditional_programs;
static size_t constant_programs;
static size_t constant_rejections;
static size_t alias_programs, alias_rejections;
static size_t namespace_programs, namespace_rejections;
static size_t replacement_enum_programs, enum_rejections;
static size_t record_programs, record_rejections;
static size_t scalar_expression_programs, scalar_expression_rejections;
static size_t aggregate_expression_programs, aggregate_expression_rejections;
static uint32_t aggregate_expression_forms, aggregate_expression_mutations, aggregate_expression_branches;
static size_t nix_function_programs, nix_function_rejections;
static size_t nix_binding_programs, nix_binding_rejections;
static size_t nix_range_programs, nix_range_rejections;
static size_t nix_while_programs, nix_while_rejections;
static size_t grouped_while_programs, grouped_while_rejections;
static uint32_t grouped_while_forms;
static size_t nix_loop_block_rejections;
static size_t infix_while_programs, infix_while_rejections;
static uint32_t infix_while_forms;
static size_t postfix_while_programs, postfix_while_rejections;
static uint32_t postfix_while_forms;
static size_t call_while_programs, call_while_rejections;
static uint32_t call_while_forms;
static size_t record_while_programs, record_while_rejections;
static uint32_t record_while_forms;
static size_t unit_postfix_programs, unit_postfix_rejections;
static uint32_t unit_postfix_forms;
static size_t conditional_statement_programs, conditional_statement_rejections;
static uint32_t conditional_statement_forms;
static size_t indexed_call_programs, indexed_call_rejections;
static uint32_t indexed_call_forms;
static size_t hash_comment_programs, hash_comment_rejections, hash_comment_token_checks;
static uint32_t hash_comment_forms;
static size_t signature_scope_programs, signature_scope_rejections;
static uint32_t signature_scope_forms;
static size_t manifest_prefix_models;
static size_t var_parameter_models;
static uint32_t nix_function_forms, nix_function_branches, nix_binding_forms, nix_range_forms, nix_while_forms;
static char source[MAX_INPUT];
static size_t source_length;

static _Noreturn void failed(const char *message) {
    fprintf(stderr, "FAIL: %s\n", message);
    puts("fuzz: FAILED; see build/fuzz.log (fixed seed 0x4c313146)");
    exit(1);
}
static uint32_t random_number(uint32_t bound) {
    random_state ^= random_state << 13;
    random_state ^= random_state >> 17;
    random_state ^= random_state << 5;
    return random_state % bound;
}
static Context *context(const char *filename) {
    Context *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) failed("test harness allocation failed");
    ctx->filename = filename;
    return ctx;
}
static void dispose(Context *ctx) { cleanup(ctx); free(ctx); }
static Program *compile(Context *ctx, const char *text) {
    text = test_source(ctx, text);
    size_t count;
    Token *tokens = lex(ctx, text, strlen(text), &count);
    Ast *ast = parse(ctx, tokens, count);
    analyze(ctx, ast);
    Program *p = lower(ctx, ast);
    verify(ctx, p);
    return p;
}
static Program *roundtrip(Context *ctx, const Program *p) {
    write_bytecode(ctx, p, "build/fuzz-roundtrip.lbc");
    size_t size;
    const unsigned char *bytes = read_file(ctx, "build/fuzz-roundtrip.lbc", &size);
    return read_bytecode(ctx, bytes, size);
}
static void run_expected(const Program *p, int32_t expected, int status) {
    Context *ctx = context("fuzz-execution");
    ++executions;
    if (!setjmp(ctx->failure)) {
        int32_t result = execute_program(ctx, p);
        if (result != expected) failed("VM result differs from the independent model");
    }
    if (ctx->status != status) failed("unexpected VM trap status");
    dispose(ctx);
}
static void semantic_case(int32_t expected, int status) {
    ++programs;
    fprintf(stderr, "semantic case %zu: expected value=%d status=%d\nmodule test;\n%s\n", programs, expected, status, source);
    Context *ctx = context("fuzz-source");
    if (setjmp(ctx->failure)) failed("generated source or its bytecode was rejected");
    Program *p = compile(ctx, source);
    Program *loaded = roundtrip(ctx, p);
    run_expected(p, expected, status);
    run_expected(loaded, expected, status);
    if (p->global_count) {
        run_expected(p, expected, status);
        run_expected(loaded, expected, status);
    }
    dispose(ctx);
}
static void append(const char *format, ...) {
    va_list args;
    va_start(args, format);
    int count = vsnprintf(source + source_length, sizeof(source) - source_length, format, args);
    va_end(args);
    if (count < 0 || (size_t)count >= sizeof(source) - source_length) failed("generated source exceeds its buffer");
    source_length += (size_t)count;
}

/* Deserialization and verification only: arbitrary mutants may contain infinite loops. */
static void fuzz_input(const unsigned char *bytes, size_t size) {
    ++inputs;
    fprintf(stderr, "bytecode input %zu: length=%zu\n", inputs, size);
    Context *ctx = context("fuzz-bytecode");
    if (!setjmp(ctx->failure)) (void)read_bytecode(ctx, bytes, size);
    if (!ctx->status) ++accepted;
    else if (ctx->status == 65) ++rejected;
    else failed("bytecode parser returned an unexpected status");
    dispose(ctx);
}
static void fuzz_bytecode(void) {
    static const char *const sources[] = {
        "int main(){return 42;}",
        "int main(){int a[5];bool skip[5];skip[1]=true;int sum=0;"
            "for(int i=0;i<5;i++){a[i]=i*i;if(skip[i])continue;if(i==4)break;sum=sum+a[i];}return sum+29;}",
        "int choose(bool active,int value){if(active)return value;return 0;}"
            "void nop(){}int main(){nop();int a[2];a[1]=42;return choose(true,a[1]);}",
        "int fact(int n){if(n<2)return 1;return n*fact(n-1);}int main(){return fact(3)+36;}",
        "bool valid(int n){return n>0&&n<10;}int main(){int n=0;int sum=0;"
            "while(valid(n=n+1)){int a[1];a[0]=n;if(n%2==0)continue;sum=sum+a[0];if(n==5)break;}return sum+33;}",
        "int pick(int n){switch(n){case 0:return 10;case 1:case 2:return 30;default:return 99;}}"
            "int main(){return pick(0)+pick(1)+pick(2)+pick(9)-127;}",
        "const int minimum=-2147483648;namespace values{pub const int half=21;const bool ready=half*2==42&&minimum<0;}"
            "int main(){if(values::ready)return values::half*2;return 0;}",
        "const int start=40;static int counter=start;static bool active=true;int next(){return counter++;}"
            "int main(){if(active){active=false;return next()+next()-39;}return 0;}",
        "struct Pair{int x;bool ready;};Pair bump(Pair p){p.x++;return p;}"
            "int main(){Pair p=Pair{41,true};Pair q=bump(p);if(p.x!=41||!q.ready)return 1;return q.x;}",
        "enum K{A=-7,B=2147483647,C=-2147483648,Alias=-7};const K first=K::A;static K state=first;"
            "struct P{K kind;};K swap(K k){K old=state;state=k;return old;}"
            "int main(){P p=P{swap(K::C)};if(state!=K::C)return 1;switch(p.kind){case K::Alias:return 42;default:return 0;}}",
        "using Octet=byte;const Octet first=byte(41);static byte state=first;struct P{byte b;};"
            "byte next(){byte old=state;state=byte(int(state)+1);return old;}"
            "int main(){byte a[2];P p=P{next()};a[1]=state;if(int(p.b)!=41||int(a[0])!=0)return 1;"
            "switch(a[1]){case byte(42):return int(a[1]);default:return 0;}}",
        "using Text=string;const Text initial=\"a\\0\\xff\";static string cell=initial;struct P{string s;};"
            "string swap(string s){string old=cell;cell=s;return old;}"
            "int main(){P p=P{swap(\"*\")};if(p.s.length!=3||int(p.s[1])!=0||int(p.s[2])!=255||cell!=\"*\")return 1;"
            "if(\"\"!=\"\"||p.s!=initial)return 1;return int(cell[0]);}",
        "module std.io;pub extern int read_byte();pub extern void write_byte(byte b);"
            "pub extern void write_string(string s);pub extern void write_error(string s);int main(){return 42;}",
        "static int data[2];static bool ready[1];static byte bytes[2];int step(){data[1]++;return data[1];}"
            "int main(){if(data[1]!=0||ready[0]||bytes[1]!=byte(0))return 1;data[1]=40;ready[0]=true;"
            "bytes[1]=byte(1);return step()+int(bytes[1]);}"
    };
    Seed seeds[sizeof(sources) / sizeof(*sources)];
    Context *ctx = context("fuzz-seed");
    if (setjmp(ctx->failure)) failed("could not build the bytecode corpus");
    for (size_t i = 0; i < sizeof(seeds) / sizeof(*seeds); ++i) {
        Program *p = compile(ctx, sources[i]);
        run_expected(p, 42, 0);
        if (p->global_count) run_expected(p, 42, 0);
        write_bytecode(ctx, p, "build/fuzz-roundtrip.lbc");
        seeds[i].bytes = read_file(ctx, "build/fuzz-roundtrip.lbc", &seeds[i].size);
        if (seeds[i].size * 2 + 32 > MAX_INPUT) failed("seed exceeds the mutation buffer");
    }
    unsigned char *bytes = malloc(MAX_INPUT);
    if (!bytes) failed("could not allocate the mutation buffer");
    static const uint32_t words[] = {0, 1, 2, UINT32_MAX, UINT32_C(0x80000000), L_MAX_CODE + 1, L_MAX_REGISTERS + 1};
    for (size_t s = 0; s < sizeof(seeds) / sizeof(*seeds); ++s) {
        const Seed *seed = &seeds[s];
        fuzz_input(seed->bytes, seed->size);
        for (size_t cut = 0; cut < seed->size; ++cut) fuzz_input(seed->bytes, cut);
        for (size_t at = 0; at < seed->size; ++at) {
            memcpy(bytes, seed->bytes, seed->size);
            bytes[at] ^= 255;
            fuzz_input(bytes, seed->size);
        }
        /* BC1.10 host trailer (last 4 bytes, count): oversized host/parameter
           counts must reject before allocating. No seed has hosts, so random
           mutation alone never reaches the parameter_count guard. */
        {
            static const uint32_t counts[] = {UINT32_MAX, L_MAX_HOSTS + 1};
            for (size_t k = 0; k < sizeof(counts) / sizeof(*counts); ++k) {
                memcpy(bytes, seed->bytes, seed->size);
                for (unsigned j = 0; j < 4; ++j)
                    bytes[seed->size - 4 + j] = (unsigned char)(counts[k] >> (8 * j));
                fuzz_input(bytes, seed->size);
            }
            static const uint32_t params[] = {UINT32_MAX, L_MAX_SLOTS + 1};
            for (size_t k = 0; k < sizeof(params) / sizeof(*params); ++k) {
                size_t at = seed->size - 4;
                uint32_t fields[] = {1, 1, (uint32_t)TY_INT, params[k]}; /* hosts, name len, result, params */
                memcpy(bytes, seed->bytes, at);
                for (unsigned f = 0; f < 2; ++f)
                    for (unsigned j = 0; j < 4; ++j) bytes[at++] = (unsigned char)(fields[f] >> (8 * j));
                bytes[at++] = 'h';
                for (unsigned f = 2; f < 4; ++f)
                    for (unsigned j = 0; j < 4; ++j) bytes[at++] = (unsigned char)(fields[f] >> (8 * j));
                fuzz_input(bytes, at);
            }
        }
        for (unsigned iteration = 0; iteration < 256; ++iteration) {
            size_t size = seed->size, at = random_number((uint32_t)size);
            memcpy(bytes, seed->bytes, size);
            switch (iteration % 9) {
            case 0: bytes[at] ^= (unsigned char)(1u << random_number(8)); break;
            case 1: bytes[at] = (unsigned char)random_number(256); break;
            case 2: {
                at = random_number((uint32_t)size - 3);
                uint32_t value = words[random_number(sizeof(words) / sizeof(*words))];
                for (unsigned j = 0; j < 4; ++j) bytes[at + j] = (unsigned char)(value >> (8 * j));
                break;
            }
            case 3:
                memmove(bytes + at + 1, bytes + at, size - at);
                bytes[at] = (unsigned char)random_number(256); ++size; break;
            case 4: {
                size_t available = size - at;
                size_t removed = 1 + random_number((uint32_t)(available > 16 ? 16 : available));
                memmove(bytes + at, bytes + at + removed, size - at - removed); size -= removed; break;
            }
            case 5: {
                unsigned extra = 1 + random_number(16);
                for (unsigned j = 0; j < extra; ++j) bytes[size++] = (unsigned char)random_number(256);
                break;
            }
            case 6: {
                const Seed *other = &seeds[random_number(sizeof(seeds) / sizeof(*seeds))];
                size_t cut = random_number((uint32_t)other->size);
                memcpy(bytes + at, other->bytes + cut, other->size - cut); size = at + other->size - cut; break;
            }
            case 7: size = at; break;
            case 8:
                for (unsigned j = 0; j < 8; ++j) {
                    size_t position = random_number((uint32_t)size);
                    unsigned char mask = (unsigned char)random_number(256);
                    bytes[position] ^= mask;
                }
                break;
            }
            fuzz_input(bytes, size);
        }
    }
    for (unsigned i = 0; i < 64; ++i) {
        size_t size = random_number(257);
        for (size_t j = 0; j < size; ++j) bytes[j] = (unsigned char)random_number(256);
        fuzz_input(bytes, size);
    }
    free(bytes); dispose(ctx);
    if (accepted <= sizeof(seeds) / sizeof(*seeds) || !rejected) failed("mutation corpus did not exercise both outcomes");
}

/* A host-side array/flag model supplies exact, full-width results, not just exit codes. */
static void model_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned length = 1 + random_number(16), operations = 8 + random_number(33);
        int32_t data[16] = {0}; bool flags[16] = {false}; int64_t expected = 0;
        source_length = 0;
        append("int main(){int data[%u];bool flags[%u];int sum=0;int cursor=0;", length, length);
        for (unsigned op = 0; op < operations; ++op) {
            unsigned at = random_number(length), other = random_number(length);
            int32_t value = (int32_t)random_number(201) - 100;
            switch (random_number(8)) {
            case 0: append("data[%u]=%d;", at, value); data[at] = value; break;
            case 1: append("sum=sum+data[%u]++;", at); expected += data[at]++; break;
            case 2: append("sum=sum+data[%u]--;", at); expected += data[at]--; break;
            case 3:
                append("cursor=%u;sum=sum+data[cursor++]++;sum=sum+cursor;", at);
                expected += data[at]++; expected += at + 1; break;
            case 4: append("flags[%u]=!flags[%u];", at, at); flags[at] = !flags[at]; break;
            case 5:
                append("data[%u]=data[%u]+%d;", at, other, value);
                data[at] = data[other] + value; break;
            case 6:
                append("if(flags[%u])data[%u]=%d;else data[%u]=%d;", at, at, value, at, -value);
                data[at] = flags[at] ? value : -value; break;
            case 7:
                append("sum=sum+data[%u];if(flags[%u])sum++;else sum--;", at, at);
                expected += data[at]; expected += flags[at] ? 1 : -1; break;
            }
        }
        unsigned stop = random_number(length + 1);
        append("for(int i=0;i<%u;i++){if(i==%u)break;if(flags[i])continue;sum=sum+data[i]*(i+1);}", length, stop);
        for (unsigned i = 0; i < stop; ++i) if (!flags[i]) expected += (int64_t)data[i] * (i + 1);
        append("for(int i=0;i<%u;i++){sum=sum+data[i]*(i+1);if(flags[i])sum=sum+17;}return sum;}", length);
        for (unsigned i = 0; i < length; ++i) {
            expected += (int64_t)data[i] * (i + 1);
            if (flags[i]) expected += 17;
        }
        if (expected < INT32_MIN || expected > INT32_MAX) failed("model result exceeds int range");
        semantic_case((int32_t)expected, 0);
    }
}
static void bounds_cases(void) {
    for (unsigned length = 1; length <= 16; ++length) {
        int32_t indexes[] = {INT32_MIN, -(int32_t)length, -1, 0, (int32_t)length - 1,
                            (int32_t)length, (int32_t)length + 1, INT32_MAX};
        for (size_t j = 0; j < sizeof(indexes) / sizeof(*indexes); ++j) {
            int32_t index = indexes[j];
            int status = index < 0 || (uint32_t)index >= length ? 70 : 0;
            for (unsigned operation = 0; operation < 6; ++operation) {
                source_length = 0;
                if (operation < 4) {
                    append("int main(){int a[%u];", length);
                    if (!operation) append("return a[%d];}", index);
                    else if (operation == 1) append("a[%d]=42;return a[%d];}", index, index);
                    else append("return a[%d]%s;}", index, operation == 2 ? "++" : "--");
                } else {
                    append("int main(){bool a[%u];", length);
                    if (operation == 5) append("a[%d]=true;", index);
                    append("if(a[%d])return 1;return 0;}", index);
                }
                int32_t expected = operation == 1 ? 42 : operation == 5 ? 1 : 0;
                semantic_case(expected, status);
            }
        }
    }
}

typedef struct { int32_t value, delta; unsigned action; } ModelLabel;
static unsigned switch_table(ModelLabel labels[8], unsigned *fallback, unsigned actions) {
    int32_t values[] = {INT32_MIN, INT32_MAX, -97, -1, 0, 1, 2, 97};
    unsigned count = random_number(9);
    *fallback = random_number(count + 1); /* count means no default. */
    for (unsigned j = 8; j > 1; --j) {
        unsigned at = random_number(j);
        int32_t saved = values[j - 1]; values[j - 1] = values[at]; values[at] = saved;
    }
    for (unsigned j = 0; j < count; ++j)
        labels[j] = (ModelLabel){values[j], (int32_t)random_number(201) - 100, random_number(actions)};
    return count;
}
static unsigned switch_target(const ModelLabel *labels, unsigned count, unsigned fallback, int32_t key) {
    for (unsigned j = 0; j < count; ++j) if (j != fallback && labels[j].value == key) return j;
    return fallback;
}
/* Interpret label bodies independently, testing every label plus two unmatched keys. */
static void switch_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        ModelLabel labels[8]; unsigned fallback;
        unsigned count = switch_table(labels, &fallback, 4);
        int32_t initial = (int32_t)random_number(201) - 100;
        int32_t after = (int32_t)random_number(201) - 100, expected = 0;
        source_length = 0;
        append("int pick(int key){int sum=%d;int cursor=0;int keys[1];keys[0]=key;switch(keys[cursor++]){", initial);
        for (unsigned j = 0; j < count; ++j) {
            if (j == fallback) append("default:");
            else append("case %d:", labels[j].value);
            unsigned action = labels[j].action;
            if (!action) continue; /* Empty labels fall into the next body. */
            append("sum=sum+%d;", labels[j].delta);
            if (action == 2) append("break;1/0;");
            if (action == 3) append("return sum+cursor*37;1/0;");
        }
        append("}return sum+%d+cursor*37;}int main(){int total=0;", after);
        for (unsigned sample = 0; sample < count + 2; ++sample) {
            int32_t key = sample < count ? labels[sample].value : sample == count ? -1001 : 1001;
            int32_t result = initial; bool returned = false;
            for (unsigned at = switch_target(labels, count, fallback, key); at < count; ++at) {
                unsigned action = labels[at].action;
                if (!action) continue;
                result += labels[at].delta;
                if (action == 3) returned = true;
                if (action >= 2) break;
            }
            expected += result + 37 + (returned ? 0 : after);
            append("total=total+pick(%d);", key);
        }
        append("return total;}");
        semantic_case(expected, 0);
    }
}
/* Nested breaks stay in their switch; continues skip switches and reach the loop. */
static void switch_loop_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        ModelLabel labels[8]; unsigned fallback;
        unsigned count = switch_table(labels, &fallback, 5), length = count + 2;
        int32_t initial = (int32_t)random_number(201) - 100, expected = initial;
        source_length = 0;
        append("int main(){int sum=%d;int cursor=0;int keys[%u];", initial, length);
        for (unsigned sample = 0; sample < length; ++sample) {
            int32_t key = sample < count ? labels[sample].value : sample == count ? -1001 : 1001;
            append("keys[%u]=%d;", sample, key);
            bool continued = false;
            for (unsigned at = switch_target(labels, count, fallback, key); at < count; ++at) {
                expected += labels[at].delta;
                unsigned action = labels[at].action;
                if (action == 1) break;
                if (action == 2) { continued = true; break; }
                if (action == 3) expected += (key == labels[at].value ? 17 : -11) + 5;
                if (action == 4) {
                    continued = key == labels[at].value;
                    if (!continued) expected += 10;
                    break;
                }
            }
            if (!continued) expected += 101;
        }
        if (test % 2) append("int i=0;while(i<%u){i++;", length);
        else append("for(int i=0;i<%u;i++){", length);
        append("switch(keys[cursor++]){");
        for (unsigned j = 0; j < count; ++j) {
            if (j == fallback) append("default:");
            else append("case %d:", labels[j].value);
            append("sum=sum+%d;", labels[j].delta);
            switch (labels[j].action) {
            case 0: break; /* Fall through. */
            case 1: append("break;"); break;
            case 2: append("continue;1/0;"); break;
            case 3:
                append("switch(keys[cursor-1]){case %d:sum=sum+17;break;default:sum=sum-11;}sum=sum+5;", labels[j].value);
                break;
            case 4:
                append("switch(keys[cursor-1]){case %d:continue;default:sum=sum+7;break;}sum=sum+3;break;", labels[j].value);
                break;
            }
        }
        append("}sum=sum+101;}return sum+cursor*37;}");
        semantic_case(expected + (int32_t)length * 37, 0);
    }
}
static void switch_limit_cases(void) {
    for (unsigned has_default = 0; has_default < 2; ++has_default) {
        unsigned count = L_MAX_CASES - has_default;
        source_length = 0;
        append("int pick(int key){switch(key){");
        for (unsigned j = 0; j < count; ++j) append("case %u:", j);
        append("return 42;");
        if (has_default) append("default:return 7;");
        append("}return 0;}int main(){return pick(0)+pick(%u)+pick(%u);}", count - 1, count);
        semantic_case(84 + (has_default ? 7 : 0), 0);
    }
}

/* Independent lengths, indexes and dispatch outcomes for folded storage/label expressions. */
static void shape_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        uint32_t length = 1 + random_number(16);
        int32_t anchor = (int32_t)random_number(2001) - 1000;
        int32_t factor = (int32_t)random_number(201) - 100;
        int32_t delta = (int32_t)random_number(4) - 1;
        uint32_t index = delta == -1 ? 0 : delta == 0 ? length - 1 : length / 2;
        source_length = 0;
        append("using Index=int;const Index span=limits::width;"
               "namespace limits{const Index width=%u;const Index anchor=%d;}"
               "const Index choice=limits::anchor+(%d);"
               "Index pick(Index key){Index data[(span*3+2)/3];"
               "for(Index i=0;i<span;i++)data[i]=(i+1)*(%d);"
               "switch(key){case limits::anchor-1:return data[0];"
               "case limits::anchor+0:return data[span-1];"
               "case limits::anchor+1:return data[span/2];"
               "default:return data[span];}}int main(){return pick(choice);}", length, anchor, delta, factor);
        ++shape_programs;
        semantic_case((int32_t)(index + 1) * factor, delta == 2 ? 70 : 0);
    }
}

typedef struct { int32_t variable; int status; } ExpressionModel;
static int32_t expression_checked(ExpressionModel *model, int64_t value) {
    if (model->status) return 0;
    if (value < INT32_MIN || value > INT32_MAX) { model->status = 70; return 0; }
    return (int32_t)value;
}
static int32_t expression_value(void) {
    static const int32_t edges[] = {INT32_MIN, INT32_MIN + 1, INT32_MAX - 1, INT32_MAX, -97, -1, 0, 1, 97};
    return random_number(2) ? edges[random_number(sizeof(edges) / sizeof(*edges))] : (int32_t)random_number(201) - 100;
}
/* Emit typed expressions while a host-side model tracks values, effects and traps. */
static int32_t expression_model(ExpressionModel *model, unsigned depth, bool boolean) {
    if (depth && !random_number(7)) {
        append("(if ");
        int32_t condition = expression_model(model, depth - 1, true);
        ExpressionModel yes = *model, no = *model;
        append(" then ");
        int32_t a = expression_model(&yes, depth - 1, boolean);
        append(" else ");
        int32_t b = expression_model(&no, depth - 1, boolean);
        append(")");
        /* Generate both alternatives, but commit only the selected model state. */
        *model = condition ? yes : no;
        return condition ? a : b;
    }
    if (boolean) {
        unsigned kind = random_number(depth ? 6 : 2);
        if (!kind) {
            int32_t value = (int32_t)random_number(2);
            append(value ? "true" : "false"); return value;
        }
        if (kind == 1) {
            static const char *const operators[] = {"==", "!=", "<", "<=", ">", ">="};
            unsigned op = random_number(6);
            append("("); int32_t a = expression_model(model, depth ? depth - 1 : 0, false);
            append("%s", operators[op]); int32_t b = expression_model(model, depth ? depth - 1 : 0, false);
            append(")");
            switch (op) {
            case 0: return a == b; case 1: return a != b; case 2: return a < b;
            case 3: return a <= b; case 4: return a > b; default: return a >= b;
            }
        }
        if (kind == 2) {
            append("(!"); int32_t value = expression_model(model, depth - 1, true); append(")"); return !value;
        }
        if (kind == 5) {
            append("(let var flag:bool=");
            int32_t flag = expression_model(model, depth - 1, true);
            append(";in (flag=!flag)==");
            int32_t value = expression_model(model, depth - 1, true);
            append(")"); return (!flag) == value;
        }
        append("("); int32_t a = expression_model(model, depth - 1, true);
        bool conjunction = kind == 3;
        append(conjunction ? "&&" : "||");
        ExpressionModel skipped = *model;
        bool shorted = conjunction ? !a : a != 0;
        int32_t b = expression_model(shorted ? &skipped : model, depth - 1, true);
        append(")"); return conjunction ? a && b : a || b;
    }
    unsigned kind = random_number(depth ? 10 : 6);
    if (kind < 6) {
        int32_t value = expression_value();
        if (!kind || kind == 5) { append("(%d)", value); return value; }
        if (kind == 1) { append("n"); return model->variable; }
        if (kind == 4) {
            append("(n=%d)", value);
            if (!model->status) model->variable = value;
            return value;
        }
        bool increment = kind == 2;
        append(increment ? "n++" : "n--");
        int32_t old = model->variable;
        int32_t next = expression_checked(model, (int64_t)old + (increment ? 1 : -1));
        if (!model->status) model->variable = next;
        return old;
    }
    if (kind == 6) {
        bool negative = random_number(2) != 0;
        append(negative ? "(-" : "(+");
        int32_t value = expression_model(model, depth - 1, false);
        append(")"); return expression_checked(model, negative ? -(int64_t)value : value);
    }
    if (kind == 9) {
        append("(let var n:int=");
        int32_t initial = expression_model(model, depth - 1, false);
        /* The initializer changes outer n before the new binding shadows it. */
        int32_t outer = model->variable;
        model->variable = initial;
        append(";in ");
        int32_t value = expression_model(model, depth - 1, false);
        model->variable = outer;
        append(")"); return value;
    }
    unsigned op = random_number(5);
    append(kind == 8 ? "pair(" : "(");
    int32_t a = expression_model(model, depth - 1, false);
    static const char operators[] = "+-*/%";
    if (kind == 8) append(","); else append("%c", operators[op]);
    int32_t b = expression_model(model, depth - 1, false);
    append(")");
    if (model->status) return 0;
    if (kind == 8) {
        int32_t product = expression_checked(model, (int64_t)a * 3);
        return expression_checked(model, (int64_t)product + b);
    }
    if (op >= 3 && (!b || (a == INT32_MIN && b == -1))) { model->status = 70; return 0; }
    switch (op) {
    case 0: return expression_checked(model, (int64_t)a + b);
    case 1: return expression_checked(model, (int64_t)a - b);
    case 2: return expression_checked(model, (int64_t)a * b);
    case 3: return expression_checked(model, (int64_t)a / b);
    default: return expression_checked(model, (int64_t)a % b);
    }
}
static void expression_cases(void) {
    unsigned successes = 0, traps = 0;
    for (unsigned test = 0; test < MODEL_CASES * 4; ++test) {
        ExpressionModel model = {expression_value(), 0};
        bool boolean = test % 2 != 0;
        source_length = 0;
        append("int pair(int a,int b){return a*3+b;}int main(){int n=%d;%s value=", model.variable, boolean ? "bool" : "int");
        int32_t expected = expression_model(&model, 1 + random_number(5), boolean);
        append(";if(n!=%d)1/0;", model.variable);
        append(boolean ? "if(value)return 1;return 0;}" : "return value;}");
        if (model.status) ++traps; else ++successes;
        semantic_case(model.status ? 0 : expected, model.status);
    }
    if (!successes || !traps) failed("expression model did not exercise values and traps");
}
/* Model lexical cells directly, independently of the compiler's slot assignment. */
static int32_t let_model(int32_t outer, int32_t delta) {
    int32_t local = outer++, captured = local;
    int32_t first = local++, second = local++;
    int32_t next = first * 3 + second;
    int32_t inner = local + delta, snapshot = inner;
    first = inner++;
    int32_t result = first * 3 + snapshot + next + captured;
    return result * 2 + outer;
}
static void let_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t a = (int32_t)random_number(2001) - 1000;
        int32_t b = (int32_t)random_number(2001) - 1000;
        int32_t delta = (int32_t)random_number(201) - 100;
        source_length = 0;
        append("int pair(int a,int b){return a*3+b;}int calc(int n){"
               "int result=let var n=n++;captured=n;next=pair(n++,n++);in "
               "(let var n=n+(%d);snapshot=n;in pair(n++,snapshot))+next+captured;"
               "return result*2+n;}int main(){return calc(%d)+calc(%d);}", delta, a, b);
        ++let_programs;
        semantic_case(let_model(a, delta) + let_model(b, delta), 0);
    }
}
static int32_t conditional_model(int32_t outer, int32_t pivot) {
    bool selected = outer++ < pivot;
    int32_t local = outer++, snapshot = local;
    int32_t value = selected ? local++ + snapshot : local-- - snapshot;
    return value * 3 + outer;
}
static void conditional_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t initial = (int32_t)random_number(2001) - 1000, pivot = initial + 1;
        source_length = 0;
        append("int calc(int n,int pivot){int result=if n++<pivot "
               "then (let var n=n++;snapshot=n;in n++ +snapshot) "
               "else (let var n=n++;snapshot=n;in n-- -snapshot);return result*3+n;}"
               "int main(){return calc(%d,%d)+calc(%d,%d);}", initial, pivot, initial + 1, pivot);
        ++conditional_programs;
        semantic_case(conditional_model(initial, pivot) + conditional_model(initial + 1, pivot), 0);
    }
}
/* Bounded forward DAGs, modeled in int64_t; execute only known, nontrapping results. */
static void constant_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t values[12];
        char expressions[12][96];
        for (unsigned n = 0; n < 12; ++n) {
            unsigned a = n ? random_number(n) : 0, b = n ? random_number(n) : 0;
            unsigned op = random_number(5);
            if (!n || !random_number(3)) {
                values[n] = test % 2 ? expression_value()
                    : (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
                snprintf(expressions[n], sizeof(expressions[n]), "(%d)", values[n]);
            } else {
                int64_t left = values[a], right = values[b], value;
                /* Avoid undefined host division and keep every intermediate in L's int range. */
                if (op >= 3 && (!right || (left == INT32_MIN && right == -1))) right = 7;
                value = op == 0 ? left + right : op == 1 ? left - right : op == 2 ? left * right
                    : op == 3 ? left / right : left % right;
                if (value < INT32_MIN || value > INT32_MAX || right != values[b]) {
                    unsigned divisor = 1 + random_number(31);
                    value = left / divisor;
                    snprintf(expressions[n], sizeof(expressions[n]), "c%u/%u", a, divisor);
                } else snprintf(expressions[n], sizeof(expressions[n]), "c%u%c c%u", a, "+-*/%"[op], b);
                values[n] = (int32_t)value;
            }
        }
        source_length = 0;
        append("using Count=int;using Flag=bool;");
        /* Reverse declaration order forces forward resolution through both spellings. */
        for (unsigned n = 12; n-- > 0;) {
            if ((test + n) % 2) append("c%u:Count=%s;", n, expressions[n]);
            else append("const Count c%u=%s;", n, expressions[n]);
            append("b%u:Flag=c%u==(%d)", n, n, values[n]);
            if (n < 11) append("&&b%u", n + 1);
            append(";");
        }
        append("safe:bool=false&&(1/0==0);int pass(int value){return value;}"
               "int main(){return if b0&&!safe then (let c0=pass(c%u);in c0) else 1/0;}", test % 12);
        ++constant_programs;
        semantic_case(values[test % 12], 0);
    }
}
static void constant_rejection(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid name-first constant was accepted");
    }
    if (ctx->status != 65) failed("constant rejection returned an unexpected status");
    ++constant_rejections;
}
static void constant_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned constant context could not compile valid source");
    Program *p = compile(ctx, "answer:int=base+2;base:int=40;int main(){return answer;}");
    if (p->global_count) failed("constant recovery allocated VM global storage");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void constant_recovery(void) {
    static const char *const invalid[] = {
        "answer:int=;int main(){return 0;}",
        "answer:string=\"42\";int main(){return 0;}",
        "answer:int=true;int main(){return 0;}",
        "answer:int=base;base:int=answer;int main(){return 0;}",
        "answer:int=2147483647+1;int main(){return 0;}",
        "answer:int=1/0;int main(){return 0;}"
    };
    Context *ctx = context("constant-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            constant_rejection(ctx, invalid[n]);
            cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("constant rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "constant-recovery";
            constant_success(ctx);
            cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Four independent scalar models use forward aliases through both migration spellings. */
static void alias_cases(void) {
    static const char *const names[] = {"I", "F", "O", "T"};
    static const char *const types[] = {"int", "bool", "byte", "string"};
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t value = test % 2 ? expression_value()
            : (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
        bool flag = random_number(2) != 0;
        unsigned octet = random_number(256);
        source_length = 0;
        for (unsigned n = 0; n < 8; ++n) {
            for (unsigned kind = 0; kind < 4; ++kind) {
                if ((test + n + kind) % 2) append("%s%u=alias ", names[kind], n);
                else append("using %s%u=", names[kind], n);
                if (n < 7) append("%s%u;", names[kind], n + 1);
                else append("%s;", types[kind]);
            }
        }
        append("answer:I0=(%d);ready:F0=%s;const O0 octet=byte(%u);const T0 text=\"a\\0\\xff\";"
               "I0 pass(const I0 n){return n;}int main(){I0 value=pass(answer);F0 active=ready;"
               "O0 bytes[1];bytes[0]=octet;T0 copy=text;"
               "if(value!=(%d)||active!=%s||int(bytes[0])!=%u||copy.length!=3||int(copy[1])!=0||int(copy[2])!=255)1/0;"
               "return let value:I0=value;in value;}", value, flag ? "true" : "false", octet,
               value, flag ? "true" : "false", octet);
        ++alias_programs;
        semantic_case(value, 0);
    }
}
static void alias_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid replacement alias was accepted");
    }
    if (ctx->status != 65) failed("alias rejection returned an unexpected status");
    ++alias_rejections;
}
static void alias_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned alias context rejected valid source");
    Program *p = compile(ctx, "Count=alias Value;Value=alias int;answer:Count=42;Count main(){return answer;}");
    if (p->global_count || p->struct_count || p->enum_count) failed("scalar aliases allocated runtime storage/types");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void alias_recovery(void) {
    static const char *const invalid[] = {
        "Count=alias;int main(){return 0;}",
        "Count=alias void;int main(){return 0;}",
        "Count=alias Other;Other=alias Count;int main(){return 0;}",
        "Count=alias int;using Count=int;int main(){return 0;}"
    };
    Context *ctx = context("alias-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            alias_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("alias rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "alias-recovery";
            alias_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Host-side shared cells model relative lookup through nested/reopened namespaces. */
static void namespace_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t initial = test % 2 ? expression_value()
            : (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
        int32_t delta = (int32_t)random_number(201) - 100;
        int64_t result = (int64_t)initial + delta;
        if (result < INT32_MIN || result > INT32_MAX) delta = -delta;
        int32_t expected = (int32_t)((int64_t)initial + delta);
        source_length = 0;
        append("bias:int=900;int step(int n){return 1/0;}"
               "outer=namespace{Count=alias int;bias:int=(%d);static Count cell=(%d);"
               "left=namespace{Count read(){return cell;}};};"
               "namespace outer{right=namespace{Count run(){return step(bias);}};"
               "Count step(Count amount){cell=cell+amount;return left::read();}}"
               "int main(){int first=outer::right::run();int second=outer::left::read();"
               "if(first!=second||outer::cell!=(%d)||bias!=900)1/0;return second;}", delta, initial, expected);
        ++namespace_programs;
        semantic_case(expected, 0);
    }
}
static void namespace_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid replacement namespace was accepted");
    }
    if (ctx->status != 65) failed("namespace rejection returned an unexpected status");
    ++namespace_rejections;
}
static void namespace_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned namespace context rejected valid source");
    Program *p = compile(ctx, "n=namespace{answer:int=42;};namespace n{int get(){return answer;}}int main(){return n::get();}");
    if (p->global_count || p->struct_count || p->enum_count) failed("namespace allocated runtime storage/types");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void namespace_recovery(void) {
    static const char *const invalid[] = {
        "n=namespace{}int main(){return 0;}",
        "pub n=namespace{};int main(){return 0;}",
        "n=namespace{value:int=1;};namespace n{const int value=2;}int main(){return 0;}",
        "n=namespace{int get(){return missing();}};int main(){return 0;}"
    };
    Context *ctx = context("namespace-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            namespace_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("namespace rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "namespace-recovery";
            namespace_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Model full-width enum values and dispatch independently, preserving nominal cells/copies. */
static void replacement_enum_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t base = (int32_t)random_number(2001) - 1000;
        int32_t values[] = {base, base + 1, base, INT32_MIN, INT32_MIN + 1, INT32_MAX, 0, 1, -97};
        unsigned initial = random_number(9), next = random_number(9);
        source_length = 0;
        append("Kind=enum{M0=base;M1;M2=base;M3=-2147483648;M4;M5=2147483647;M6=0;M7;M8=-97;};"
               "base:int=%d;const Kind seed=Kind::M%u;static Kind cell=seed;struct Box{Kind kind;};"
               "Kind swap(Kind value){Kind old=cell;cell=value;return old;}int score(Kind value){switch(value){", base, initial);
        for (unsigned n = 0; n < 9; ++n) {
            bool duplicate = false;
            for (unsigned p = 0; p < n; ++p) if (values[p] == values[n]) duplicate = true;
            if (!duplicate) append("case Kind::M%u:return (%d);", n, values[n]);
        }
        append("default:return 1/0;}}int main(){Kind old=swap(Kind::M%u);Box original=Box{old};Box copy=original;"
               "copy.kind=cell;if(original.kind!=Kind::M%u||copy.kind!=Kind::M%u||old!=seed)1/0;return score(copy.kind);}",
               next, initial, next);
        ++replacement_enum_programs;
        semantic_case(values[next], 0);
    }
}
static void enum_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid replacement enum was accepted");
    }
    if (ctx->status != 65) failed("enum rejection returned an unexpected status");
    ++enum_rejections;
}
static void enum_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned enum context rejected valid source");
    Program *p = compile(ctx, "Kind=enum{A=42;};int main(){switch(Kind::A){case Kind::A:return 42;default:return 0;}}");
    if (p->enum_count != 1 || p->global_count || p->struct_count) failed("replacement enum has incorrect runtime metadata");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void enum_recovery(void) {
    static const char *const invalid[] = {
        "Kind=enum{};int main(){return 0;}",
        "Kind=enum{A;A;};int main(){return 0;}",
        "Kind=enum{A=2147483647;Next;};int main(){return 0;}",
        "Kind=enum{A};int main(){return 0;}"
    };
    Context *ctx = context("enum-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            enum_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("enum rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "enum-recovery";
            enum_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Model written initializer order separately from declaration indexes and value copies. */
static void record_cases(void) {
    static const char *const fields[] = {"left", "right", "active", "octet", "text", "kind"};
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t value = test % 2 ? expression_value()
            : (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
        unsigned order[] = {0, 1, 2, 3, 4, 5}, start = random_number(101), counter = start;
        unsigned right = 0, octet = 0; bool active = false, short_text = false, cold = false;
        for (unsigned n = 6; n > 1; --n) {
            unsigned at = random_number(n), saved = order[n - 1]; order[n - 1] = order[at]; order[at] = saved;
        }
        source_length = 0;
        append("Kind=enum{Cold=-2147483648;Hot=2147483647;};"
               "Packet=record{left:int;right:int;active:bool;octet:byte;text:string;kind:Kind;};"
               "static int counter=%u;int take(int value){counter++;return value;}int index(){return counter++;}"
               "bool flag(){return counter++%%2==0;}byte octet(){return byte(counter++%%256);}"
               "string text(){if(counter++%%2==0)return \"*\";return \"a\\0\\xff\";}"
               "Kind kind(){if(counter++%%2==0)return Kind::Cold;return Kind::Hot;}"
               "Packet change(Packet p){p.left=0;return p;}int main(){Packet original=Packet{", start);
        for (unsigned n = 0; n < 6; ++n) {
            unsigned field = order[n], before = counter++;
            append("%s=", fields[field]);
            switch (field) {
            case 0: append("take((%d));", value); break;
            case 1: append("index();"); right = before; break;
            case 2: append("flag();"); active = before % 2 == 0; break;
            case 3: append("octet();"); octet = before % 256; break;
            case 4: append("text();"); short_text = before % 2 == 0; break;
            default: append("kind();"); cold = before % 2 == 0; break;
            }
        }
        append("};Packet copy=change(original);if(original.left!=(%d)||original.right!=%u||original.active!=%s||"
               "int(original.octet)!=%u||original.text!=%s||original.kind!=Kind::%s||counter!=%u||copy.left!=0)1/0;return original.left;}",
               value, right, active ? "true" : "false", octet, short_text ? "\"*\"" : "\"a\\0\\xff\"", cold ? "Cold" : "Hot", counter);
        ++record_programs;
        semantic_case(value, 0);
    }
}
static void record_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid named record initializer was accepted");
    }
    if (ctx->status != 65) failed("record rejection returned an unexpected status");
    ++record_rejections;
}
static void record_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned record context rejected valid source");
    Program *p = compile(ctx, "Pair=record{x:int;ready:bool;};int main(){Pair p=Pair{ready=true;x=42;};return if p.ready then p.x else 0;}");
    if (p->struct_count != 1 || p->enum_count || p->global_count) failed("record has incorrect runtime metadata");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void record_recovery(void) {
    static const char *const invalid[] = {
        "Pair=record{x:int;};int main(){Pair p=Pair{unknown=1;};return 0;}",
        "Pair=record{x:int;};int main(){Pair p=Pair{x=1;x=2;};return 0;}",
        "Pair=record{x:int;};int main(){Pair p=Pair{};return 0;}",
        "Pair=record{x:int;};int main(){Pair p=Pair{x=true;};return 0;}"
    };
    Context *ctx = context("record-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            record_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("record rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "record-recovery";
            record_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
typedef struct { int32_t cell; uint32_t ticks; } ScalarExpressionModel;
static const char *scalar_expression_type(unsigned kind) {
    return kind == 0 ? "Octet" : kind == 1 ? "Text" : "Kind";
}
static void scalar_expression_literal(unsigned kind, int32_t value) {
    if (!kind) append("byte(%d)", value);
    else if (kind == 1) {
        static const char *const text[] = {"\"\"", "\"*\"", "\"a\\0\\xff\""};
        append("%s", text[value]);
    } else append(value == INT32_MIN ? "Kind::Low" : value == INT32_MAX ? "Kind::High" : "Kind::Pick");
}
static int32_t scalar_expression_value(unsigned kind, int32_t pick) {
    if (!kind) return (int32_t)random_number(256);
    if (kind == 1) return (int32_t)random_number(3);
    return random_number(2) ? pick : random_number(2) ? INT32_MIN : INT32_MAX;
}
/* Strings use host-side content IDs; enum values retain full-width nominal payloads. */
static int32_t scalar_expression_model(ScalarExpressionModel *model, unsigned depth, unsigned kind, int32_t pick) {
    unsigned form = random_number(depth ? 8 : 2);
    if (!form) {
        int32_t value = scalar_expression_value(kind, pick);
        scalar_expression_literal(kind, value); return value;
    }
    if (form == 1) { append("cell"); return model->cell; }
    if (form == 2) {
        append("tick("); int32_t value = scalar_expression_model(model, depth - 1, kind, pick); append(")");
        ++model->ticks; return value;
    }
    if (form == 3) {
        append("(if flip() then ");
        bool selected = model->ticks++ % 2 == 0;
        ScalarExpressionModel yes = *model, no = *model;
        int32_t a = scalar_expression_model(&yes, depth - 1, kind, pick);
        append(" else "); int32_t b = scalar_expression_model(&no, depth - 1, kind, pick); append(")");
        *model = selected ? yes : no; return selected ? a : b;
    }
    if (form == 4) {
        append("(let var cell:%s=", scalar_expression_type(kind));
        int32_t initial = scalar_expression_model(model, depth - 1, kind, pick), outer = model->cell;
        model->cell = initial;
        append(";snapshot=cell;in ");
        int32_t value = scalar_expression_model(model, depth - 1, kind, pick); append(")");
        model->cell = outer; return value;
    }
    if (form == 5) {
        append("(cell="); int32_t value = scalar_expression_model(model, depth - 1, kind, pick); append(")");
        model->cell = value; return value;
    }
    if (form == 6) {
        append("(let unused=tick("); scalar_expression_literal(kind, scalar_expression_value(kind, pick));
        append(");in "); ++model->ticks;
        int32_t value = scalar_expression_model(model, depth - 1, kind, pick); append(")"); return value;
    }
    append("last("); (void)scalar_expression_model(model, depth - 1, kind, pick);
    append(","); int32_t value = scalar_expression_model(model, depth - 1, kind, pick); append(")"); return value;
}
static void scalar_expression_cases(void) {
    for (unsigned kind = 0; kind < 3; ++kind) {
        for (unsigned test = 0; test < MODEL_CASES; ++test) {
            int32_t pick = (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
            ScalarExpressionModel model = {scalar_expression_value(kind, pick), random_number(7)};
            source_length = 0;
            const char *type = scalar_expression_type(kind);
            append("Octet=alias byte;Text=alias string;Kind=enum{Low=-2147483648;High=2147483647;Pick=(%d);};"
                   "static int ticks=%u;bool flip(){return ticks++%%2==0;}"
                   "%s tick(%s value){ticks++;return value;}%s last(%s a,%s b){return b;}"
                   "int main(){%s cell=", pick, model.ticks, type, type, type, type, type, type);
            scalar_expression_literal(kind, model.cell); append(";%s result=", type);
            int32_t expected = scalar_expression_model(&model, 1 + random_number(5), kind, pick);
            append(";if(result!="); scalar_expression_literal(kind, expected);
            append("||cell!="); scalar_expression_literal(kind, model.cell);
            append("||ticks!=%u)1/0;return 42;}", model.ticks);
            ++scalar_expression_programs; semantic_case(42, 0);
        }
    }
}
static void scalar_expression_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text);
        failed("invalid scalar expression was accepted");
    }
    if (ctx->status != 65) failed("scalar expression rejection returned an unexpected status");
    ++scalar_expression_rejections;
}
static void scalar_expression_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned scalar expression context rejected valid source");
    Program *p = compile(ctx, "K=enum{Off;On;};int main(){return let text=if true then \"*\" else \"\";"
        "octet=if text==\"*\" then byte(42) else byte(256);kind=if true then K::On else K::Off;"
        "in if kind==K::On then int(octet) else 0;}");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void scalar_expression_recovery(void) {
    static const char *const invalid[] = {
        "void f(){}int main(){return let value=f();in 0;}",
        "A=enum{X;};B=enum{X;};int main(){A value=if true then A::X else B::X;return 0;}",
        "int main(){return let value=byte(1);in int(value=byte(42));}",
        "void f(){}int main(){let in f();return 0;}"
    };
    Context *ctx = context("scalar-expression-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            scalar_expression_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("scalar expression rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "scalar-expression-recovery";
            scalar_expression_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
typedef struct { int32_t fields[6]; } AggregateExpressionValue;
typedef struct { AggregateExpressionValue cell; uint32_t ticks; } AggregateExpressionModel;
static const char *const aggregate_fields[] = {"left", "right", "active", "octet", "text", "kind"};
static void aggregate_expression_scalar(unsigned field, int32_t value) {
    if (field < 2) append("(%d)", value);
    else if (field == 2) append(value ? "true" : "false");
    else scalar_expression_literal(field - 3, value);
}
static int32_t aggregate_expression_value(unsigned field, int32_t pick) {
    if (field < 2) return random_number(2) ? expression_value()
        : (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
    if (field == 2) return (int32_t)random_number(2);
    return scalar_expression_value(field - 3, pick);
}
static AggregateExpressionValue aggregate_expression_literal(int32_t pick) {
    AggregateExpressionValue value;
    unsigned order[] = {0, 1, 2, 3, 4, 5};
    for (unsigned field = 0; field < 6; ++field) value.fields[field] = aggregate_expression_value(field, pick);
    for (unsigned n = 6; n > 1; --n) {
        unsigned at = random_number(n), saved = order[n - 1]; order[n - 1] = order[at]; order[at] = saved;
    }
    append("Packet{");
    for (unsigned n = 0; n < 6; ++n) {
        unsigned field = order[n]; append("%s=", aggregate_fields[field]);
        aggregate_expression_scalar(field, value.fields[field]); append(";");
    }
    append("}"); return value;
}
/* Host structs are copied directly: no compiler slots or aggregate offsets in this model. */
static AggregateExpressionValue aggregate_expression_model(AggregateExpressionModel *model, unsigned depth, int32_t pick) {
    unsigned form = random_number(depth ? 9 : 2);
    aggregate_expression_forms |= 1u << form;
    if (!form) return aggregate_expression_literal(pick);
    if (form == 1) { append("cell"); return model->cell; }
    if (form == 2) {
        append("touch("); AggregateExpressionValue value = aggregate_expression_model(model, depth - 1, pick); append(")");
        ++model->ticks; return value;
    }
    if (form == 3) {
        append("(if flip() then "); bool selected = model->ticks++ % 2 == 0;
        aggregate_expression_branches |= 1u << selected;
        AggregateExpressionModel yes = *model, no = *model;
        AggregateExpressionValue a = aggregate_expression_model(&yes, depth - 1, pick);
        append(" else "); AggregateExpressionValue b = aggregate_expression_model(&no, depth - 1, pick); append(")");
        *model = selected ? yes : no; return selected ? a : b;
    }
    if (form == 4) {
        append("(let var cell:Packet="); AggregateExpressionValue initial = aggregate_expression_model(model, depth - 1, pick);
        AggregateExpressionValue outer = model->cell; model->cell = initial;
        append(";in "); AggregateExpressionValue value = aggregate_expression_model(model, depth - 1, pick); append(")");
        model->cell = outer; return value;
    }
    if (form == 5) {
        append("(cell="); AggregateExpressionValue value = aggregate_expression_model(model, depth - 1, pick); append(")");
        model->cell = value; return value;
    }
    if (form == 6) {
        unsigned field = random_number(6); int32_t value = aggregate_expression_value(field, pick);
        aggregate_expression_mutations |= 1u << field;
        append("(let ignored=(cell.%s=touch(", aggregate_fields[field]); aggregate_expression_scalar(field, value);
        append("));in cell)"); model->cell.fields[field] = value; ++model->ticks; return model->cell;
    }
    if (form == 7) {
        append("last("); (void)aggregate_expression_model(model, depth - 1, pick);
        append(","); AggregateExpressionValue value = aggregate_expression_model(model, depth - 1, pick); append(")"); return value;
    }
    append("(let var saved="); AggregateExpressionValue value = aggregate_expression_model(model, depth - 1, pick);
    append(";snapshot=saved;ignored=(saved.left=touch(");
    aggregate_expression_scalar(0, (int32_t)(-(int64_t)value.fields[0] - 1));
    append("));in snapshot)"); ++model->ticks; return value;
}
static void aggregate_expression_check(const char *name, AggregateExpressionValue value) {
    for (unsigned field = 0; field < 6; ++field) {
        append("%s.%s!=", name, aggregate_fields[field]); aggregate_expression_scalar(field, value.fields[field]); append("||");
    }
}
static void aggregate_expression_cases(void) {
    random_state = UINT32_C(0x41474752);
    for (unsigned legacy = 0; legacy < 2; ++legacy) {
        for (unsigned test = 0; test < MODEL_CASES; ++test) {
            int32_t pick = (int32_t)((int64_t)random_number(65536) * 65536 + random_number(65536) + INT32_MIN);
            source_length = 0;
            append("Kind=enum{Low=-2147483648;High=2147483647;Pick=(%d);};", pick);
            append(legacy ? "struct Packet{int left;int right;bool active;byte octet;string text;Kind kind;};"
                : "Packet=record{left:int;right:int;active:bool;octet:byte;text:string;kind:Kind;};");
            AggregateExpressionModel model = {.ticks = random_number(7)};
            append("static int ticks=%u;bool flip(){return ticks++%%2==0;}"
                   "Packet touch(Packet value){ticks++;return value;}int touch(int value){ticks++;return value;}"
                   "bool touch(bool value){ticks++;return value;}byte touch(byte value){ticks++;return value;}"
                   "string touch(string value){ticks++;return value;}Kind touch(Kind value){ticks++;return value;}"
                   "Packet last(Packet a,Packet b){return b;}int main(){Packet cell=", model.ticks);
            model.cell = aggregate_expression_literal(pick); append(";Packet result=");
            AggregateExpressionValue value = aggregate_expression_model(&model, 1 + random_number(4), pick);
            append(";if("); aggregate_expression_check("result", value); aggregate_expression_check("cell", model.cell);
            append("ticks!=%u)1/0;return result.left;}", model.ticks);
            ++aggregate_expression_programs; semantic_case(value.fields[0], 0);
        }
    }
    if (aggregate_expression_forms != 511 || aggregate_expression_mutations != 63 || aggregate_expression_branches != 3)
        failed("aggregate expression model missed a form, field type or branch outcome");
}
static void aggregate_expression_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) {
        (void)compile(ctx, text); failed("invalid aggregate expression was accepted");
    }
    if (ctx->status != 65) failed("aggregate expression rejection returned an unexpected status");
    ++aggregate_expression_rejections;
}
static void aggregate_expression_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned aggregate expression context rejected valid source");
    Program *p = compile(ctx, "P=record{x:int;};P get(){return let var p=if true then P{x=42;} else P{x=1/0;};"
        "snapshot=p;changed=(p.x=0);in snapshot;}int main(){return get().x;}");
    if (p->struct_count != 1 || p->global_count) failed("aggregate expressions added unexpected runtime metadata");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void aggregate_expression_recovery(void) {
    static const char *const invalid[] = {
        "P=record{x:int;};int main(){return let p=P{x=42;};in p.x=0;}",
        "A=record{x:int;};B=record{x:int;};A get(){return if true then A{x=42;} else B{x=42;};}int main(){return 0;}",
        "int main(){int a[1];return let value=a;in 0;}",
        "void f(){}int main(){let in f();return 0;}"
    };
    Context *ctx = context("aggregate-expression-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            aggregate_expression_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("aggregate expression rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "aggregate-expression-recovery";
            aggregate_expression_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
typedef struct { int32_t counter; } NixFunctionModel;
/* Model eager direct calls independently of parameter slots and call argument vectors. */
static int32_t nix_function_model(NixFunctionModel *model, unsigned depth) {
    unsigned form = random_number(depth ? 10 : 2);
    nix_function_forms |= 1u << form;
    if (!form) {
        int32_t value = (int32_t)random_number(41) - 20;
        append("(%d)", value); return value;
    }
    if (form == 1) { append("(step ())"); return model->counter++; }
    if (form == 2) {
        append("(id ("); int32_t value = nix_function_model(model, depth - 1); append("))"); return value;
    }
    if (form >= 3 && form <= 5) {
        append("(%s(", form == 3 ? "add" : form == 4 ? "first" : "last");
        int32_t a = nix_function_model(model, depth - 1); append(")(");
        int32_t b = nix_function_model(model, depth - 1); append("))");
        return form == 3 ? a + b : form == 4 ? a : b;
    }
    if (form == 6) {
        append("(if step ()%%2==0 then "); bool yes = model->counter++ % 2 == 0;
        nix_function_branches |= 1u << yes;
        NixFunctionModel a = *model, b = *model;
        int32_t left = nix_function_model(&a, depth - 1); append(" else ");
        int32_t right = nix_function_model(&b, depth - 1); append(")");
        *model = yes ? a : b; return yes ? left : right;
    }
    if (form == 7) {
        append("(let snapshot=step ();in add snapshot ("); int32_t before = model->counter++;
        int32_t value = nix_function_model(model, depth - 1); append("))"); return before + value;
    }
    if (form == 8) {
        append("(legacy ("); int32_t a = nix_function_model(model, depth - 1); append(") (");
        int32_t b = nix_function_model(model, depth - 1); append("))"); return a - b;
    }
    unsigned length = random_number(6); int32_t total = 2;
    append("(loop %u)", length);
    for (unsigned n = 0; n < length; ++n) if (n != 1) total += model->counter++;
    return total;
}
static void nix_function_cases(void) {
    random_state = UINT32_C(0x4e495846);
    for (unsigned spelling = 0; spelling < 2; ++spelling) {
        for (unsigned test = 0; test < MODEL_CASES; ++test) {
            NixFunctionModel model = {.counter = (int32_t)random_number(11)};
            source_length = 0;
            append("static int counter=%d;", model.counter);
            append(spelling ? "int id(int x){return x;}int add(int a,int b){return a+b;}"
                "int first(int a,int b){return a;}int last(int a,int b){return b;}int step(){return counter++;}"
                : "id:int->int;id=x:x;add:int->int->int;add=a:b:a+b;"
                "first:int->int->int;first=a:b:a;last:int->int->int;last=a:b:b;step:()->int;step=counter++;");
            append("int legacy(int a,int b){return a-b;}loop:int->int;loop=n:do{int sum=0;"
                "for(int i=0;i<n;i++){if(i==1)continue;sum=add sum (step ());}"
                "int j=0;while(j<2){j++;sum++;}return sum;};main:()->int;main=do{int result=");
            int32_t value = nix_function_model(&model, 1 + random_number(4));
            append(";if(counter!=%d)1/0;return result;};", model.counter);
            ++nix_function_programs; semantic_case(value, 0);
        }
    }
    if (nix_function_forms != 1023 || nix_function_branches != 3)
        failed("Nix function model missed a call form or selected branch");
}
static void nix_function_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid Nix function was accepted"); }
    if (ctx->status != 65) failed("Nix function rejection returned an unexpected status");
    ++nix_function_rejections;
}
static void nix_function_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned Nix function context rejected valid source");
    Program *p = compile(ctx, "add:int->int->int;add=a:b:a+b;"
        "main:()->int;main=do{int total=0;for(int i=0;i<3;i++)total=add total 14;return total;};");
    if (p->global_count || p->struct_count || p->enum_count) failed("Nix syntax added unexpected runtime metadata");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void nix_function_recovery(void) {
    static const char *const invalid[] = {
        "f:int->int;g=x:x;main:()->int;main=0;",
        "f:int->int;f=x:x;main:()->int;main=f ();",
        "f:int->int->int;f=a:b:a+b;main:()->int;main=(f 20) 22;",
        "f:int->int;f=x:true;main:()->int;main=0;"
    };
    Context *ctx = context("nix-function-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            nix_function_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("Nix function rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "nix-function-recovery";
            nix_function_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Host locals are plain cells: a name-first initializer sees only the outer binding. */
typedef struct { int32_t outer, inner, loop; bool flag; } NixBindingModel;
static void nix_binding_cases(void) {
    random_state = UINT32_C(0x4e495842);
    for (unsigned spelling = 0; spelling < 2; ++spelling) {
        for (unsigned test = 0; test < MODEL_CASES; ++test) {
            NixBindingModel model = {
                .outer = (int32_t)random_number(41) - 20,
                .inner = (int32_t)random_number(41) - 20,
                .loop = (int32_t)random_number(5),
                .flag = random_number(2) != 0,
            };
            unsigned form = random_number(4);
            nix_binding_forms |= 1u << form;
            source_length = 0;
            append("main:()->int;main=do{%souter=%d;", spelling ? "int " : "var ", model.outer);
            int32_t expected = model.outer;
            if (!form) {
                append("%sinner=%d;inner=inner+%d;return inner+outer;};", spelling ? "int " : "var ", model.inner, model.inner);
                expected = model.inner + model.inner + model.outer;
            } else if (form == 1) {
                append("%sinner:bool=%s;inner=!inner;if(inner)return outer;return 0;};",
                    spelling ? "int " : "var ", model.flag ? "true" : "false");
                /* The legacy spelling cannot type a bool local; use an int branch instead. */
                if (spelling) {
                    source_length = 0;
                    append("main:()->int;main=do{int outer=%d;int inner=%d;inner=inner+%d;"
                        "if(inner>0)return outer;return 0;};", model.outer, model.inner, model.inner);
                    expected = model.inner + model.inner > 0 ? model.outer : 0;
                } else expected = model.flag ? 0 : model.outer;
            } else if (form == 2) {
                append("var sum=0;for(var i=0;i<%u;i++){sum=sum+%d;}return sum+outer;};", model.loop, model.inner);
                expected = (int32_t)model.loop * model.inner + model.outer;
            } else {
                append("{var outer=%d;outer=outer+%d;return outer;}};", model.inner, model.inner);
                expected = model.inner + model.inner;
            }
            ++nix_binding_programs; semantic_case(expected, 0);
        }
    }
    if (nix_binding_forms != 15) failed("name-first binding model missed a form");
}
static void nix_binding_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid name-first binding was accepted"); }
    if (ctx->status != 65) failed("name-first binding rejection returned an unexpected status");
    ++nix_binding_rejections;
}
static void nix_binding_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{var value;return 0;};",
        "main:()->int;main=do{var=42;return 0;};",
        "main:()->int;main=do{var value=true;value=42;return 0;};",
        "main:()->int;main=do{var value=0;for(var i=0;i<2;i++)value=byte(256);return value;};"
    };
    Context *ctx = context("nix-binding-recovery");
    for (volatile unsigned attempt = 0; attempt < 4; ++attempt) {
        for (volatile unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            nix_binding_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("name-first binding rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "nix-binding-recovery";
            if (!setjmp(ctx->failure)) {
                Program *p = compile(ctx, "main:()->int;main=do{var value=40;for(var i=0;i<2;i++)value++;return value;};");
                run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
            } else failed("cleaned name-first binding context rejected valid source");
            cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Host-side half-open range model: each form has an independent iteration count. */
static void nix_range_cases(void) {
    random_state = UINT32_C(0x4e495246);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = random_number(8);
        nix_range_forms |= 1u << form;
        int32_t a = (form == 6 ? -4 : (int32_t)random_number(6));
        int32_t b = a + (form == 7 ? 0 : (int32_t)random_number(7));
        int32_t weight = (int32_t)random_number(20) + 1, expected;
        source_length = 0;
        if (form == 4) append("static int visits=0;tick:()->int;tick=visits++;");
        append("main:()->int;main=do{var sum=0;");
        if (form == 3) {
            append("for i in %d..%d:do{for j in 0..2:do{sum=sum+%d;}}", a, b, weight);
            expected = (b - a) * 2 * weight;
        } else if (form == 4) {
            append("for i in tick ()..tick ():do{sum=sum+%d;}return if visits==2 then sum else 0;", weight);
            expected = weight;
        } else if (form == 5) {
            append("for i in %d..%d:do{sum=sum+%d;i=i+1;}", a, b, weight);
            expected = ((b - a + 1) / 2) * weight;
        } else if (form == 1) {
            int32_t skip = a + (int32_t)random_number((uint32_t)(b - a + 1));
            append("for i in %d..%d:do{if(i==%d)continue;sum=sum+%d;}", a, b, skip, weight);
            expected = (b - a - (skip >= a && skip < b ? 1 : 0)) * weight;
        } else if (form == 2) {
            int32_t stop = a + (int32_t)random_number((uint32_t)(b - a + 1));
            append("for i in %d..%d:do{if(i==%d)break;sum=sum+%d;}", a, b, stop, weight);
            expected = (stop > b ? b : stop) - a > 0 ? ((stop > b ? b : stop) - a) * weight : 0;
        } else {
            append("for i in %d..%d:do{sum=sum+%d;}", a, b, weight);
            expected = (b - a) * weight;
        }
        if (form != 4) append("return sum;");
        append("};");
        ++nix_range_programs; semantic_case(expected, 0);
    }
    if (nix_range_forms != 255) failed("range loop model missed a form");
}
static void nix_range_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid range loop was accepted"); }
    if (ctx->status != 65) failed("range loop rejection returned an unexpected status");
    ++nix_range_rejections;
}
static void nix_range_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{for i in 0..3:do{}return i;};",
        "main:()->int;main=do{for i in true..3:do{}return 0;};",
        "main:()->int;main=do{for i in 0..3 do{}return 0;};",
        "main:()->int;main=do{for i in 0..3:other return 0;};",
        "int main(){for i in 0..3:do{}return 0;}"
    };
    Context *ctx = context("nix-range-recovery");
    for (volatile unsigned attempt = 0; attempt < 4; ++attempt) {
        for (volatile unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            nix_range_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("range loop rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "nix-range-recovery";
            if (!setjmp(ctx->failure)) {
                Program *p = compile(ctx, "main:()->int;main=do{var sum=0;for i in 0..3:do{sum=sum+14;}return sum;};");
                run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
            } else failed("cleaned range loop context rejected valid source");
            cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Host-side while model: bounded conditions with independent break/continue/nesting counts. */
static void nix_while_cases(void) {
    random_state = UINT32_C(0x4e495748);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = random_number(6);
        nix_while_forms |= 1u << form;
        int32_t limit = (int32_t)random_number(7), weight = (int32_t)random_number(20) + 1, expected;
        source_length = 0;
        append("main:()->int;main=do{var n=0;var sum=0;");
        if (form == 0) {
            append("while n<%d:do{n++;sum=sum+%d;}", limit, weight);
            expected = limit * weight;
        } else if (form == 1) {
            int32_t stop = (int32_t)random_number((uint32_t)(limit + 1));
            append("while n<%d:do{n++;if(n==%d)break;sum=sum+%d;}", limit, stop, weight);
            expected = (stop > 0 && stop <= limit ? stop - 1 : limit) * weight;
        } else if (form == 2) {
            int32_t skip = (int32_t)random_number((uint32_t)(limit + 1));
            append("while n<%d:do{n++;if(n==%d)continue;sum=sum+%d;}", limit, skip, weight);
            expected = (limit - (skip > 0 && skip <= limit ? 1 : 0)) * weight;
        } else if (form == 3) {
            append("while n<%d:do{var m=0;while m<2:do{m++;sum=sum+%d;}n++;}", limit, weight);
            expected = limit * 2 * weight;
        } else if (form == 4) {
            append("while n<%d:do{n=n+2;sum=sum+%d;}", limit, weight);
            expected = ((limit + 1) / 2) * weight;
        } else {
            append("while n<%d:do{n++;if(n==1)return sum+%d;}return -1;", limit, weight);
            expected = limit > 0 ? weight : -1;
        }
        append("return sum;};");
        ++nix_while_programs; semantic_case(expected, 0);
    }
    if (nix_while_forms != 63) failed("while loop model missed a form");
}
static void nix_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid while loop was accepted"); }
    if (ctx->status != 65) failed("while loop rejection returned an unexpected status");
    ++nix_while_rejections;
}
static void nix_while_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{var n=0;while n<3 do{n++;}return 0;};",
        "main:()->int;main=do{var n=0;while n<3:other return 0;};",
        "main:()->int;main=do{while 1:do{}return 0;};",
        "int main(){int n=0;while n<3:do{n++;}return n;}"
    };
    Context *ctx = context("nix-while-recovery");
    for (volatile unsigned attempt = 0; attempt < 4; ++attempt) {
        for (volatile unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            nix_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("while loop rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "nix-while-recovery";
            if (!setjmp(ctx->failure)) {
                Program *p = compile(ctx, "main:()->int;main=do{var n=0;while n<3:do{n++;}return n+39;};");
                run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
            } else failed("cleaned while loop context rejected valid source");
            cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Grouping must preserve condition effects and both Nix/C loop-body spellings. */
static void grouped_while_cases(void) {
    random_state = UINT32_C(0x47525057);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, limit = random_number(7), skip = random_number(limit + 2), stop = random_number(limit + 2);
        int32_t weight = (int32_t)random_number(20) + 1, expected = 0;
        unsigned final = 0; bool stopped = false;
        for (unsigned value = 1; value <= limit; ++value) {
            final = value;
            if (value == skip) continue;
            expected += (int32_t)value * weight;
            if (value == stop) { stopped = true; break; }
        }
        unsigned calls = final + !stopped;
        grouped_while_forms |= 1u << form;
        source_length = 0;
        append("static int calls=0;");
        if (form == 7) {
            append("bool check(int n,int bound){calls++;return n<bound;}int main(){int n=0;int sum=0;while(check(n,%u))", limit);
        } else {
            append("check:int->int->bool;check=n:bound:do{calls++;return n<bound;};"
                "main:()->int;main=do{var n=0;var sum=0;while ");
            if (form == 0 || form == 6) append("(check n %u)", limit);
            else if (form == 1) append("((check n %u))", limit);
            else if (form == 2) append("(let current=n;in check current %u)", limit);
            else if (form == 3) append("(if check n %u then true else false)", limit);
            else if (form == 4) append("(false||check n %u)", limit);
            else append("(true&&check n %u)", limit);
            if (form != 6) append(":do");
        }
        append("{n++;if(n==%u)continue;sum=sum+n*%d;if(n==%u)break;}"
            "if(n!=%u||calls!=%u)1/0;return sum;}", skip, weight, stop, final, calls);
        if (form != 7) append(";");
        ++grouped_while_programs; semantic_case(expected, 0);
    }
    if (grouped_while_forms != 255) failed("grouped while model missed a condition or body spelling");
}
static void grouped_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid grouped while was accepted"); }
    if (ctx->status != 65) failed("grouped while rejection returned an unexpected status");
    ++grouped_while_rejections;
}
static void grouped_while_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned grouped while context rejected valid source");
    Program *p = compile(ctx, "main:()->int;main=do{var n=0;while (let current=n;in current<3):do{n++;}return n+39;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void grouped_while_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{while (1):do{}return 0;};",
        "main:()->int;main=do{while (false):return 0;};",
        "main:()->int;main=do{while (false):other return 0;};",
        "main:()->int;main=do{while ((false):do{}return 0;};"
    };
    Context *ctx = context("grouped-while-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            grouped_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("grouped while rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "grouped-while-recovery";
            grouped_while_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Independent loop counts cover continued groups and ambiguous C unary bodies. */
static void infix_while_cases(void) {
    random_state = UINT32_C(0x494e4657);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, limit = random_number(7), skip = random_number(limit + 2), stop = random_number(limit + 2);
        int32_t weight = (int32_t)random_number(20) + 1, expected = 0;
        unsigned final = 0; bool stopped = false;
        for (unsigned value = 1; value <= limit; ++value) {
            final = value;
            if (form < 6 && value == skip) continue;
            expected += (int32_t)value * weight;
            if (form < 6 && value == stop) { stopped = true; break; }
        }
        unsigned checks = final + !stopped;
        infix_while_forms |= 1u << form;
        source_length = 0;
        append("static int checks=0;value:int->int;value=n:do{checks++;return n;};"
            "check:int->bool;check=n:do{checks++;return n<%u;};"
            "main:()->int;main=do{var n=0;var sum=0;while ", limit);
        if (form == 0) append("(value n)+1<=%u", limit);
        else if (form == 1) append("(value n)-1<%d", (int)limit - 1);
        else if (form == 2) append("(value n)*2<%u", limit * 2);
        else if (form == 3) append("(value n)/1<%u", limit);
        else if (form == 4) append("(check n)&&true");
        else if (form == 5) append("(value n)+(let bias:int=1;in bias)<=%u", limit);
        else append("(check n)");
        if (form < 6) append(":do{n++;if(n==%u)continue;sum=sum+n*%d;if(n==%u)break;}", skip, weight, stop);
        else append("%clet old:int=n++;in sum=sum+n*%d;", form == 6 ? '+' : '-', weight);
        append("if(n!=%u||checks!=%u)1/0;return sum;};", final, checks);
        ++infix_while_programs; semantic_case(expected, 0);
    }
    if (infix_while_forms != 255) failed("infix while model missed a condition or body spelling");
}
static void infix_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid infix while was accepted"); }
    if (ctx->status != 65) failed("infix while rejection returned an unexpected status");
    ++infix_while_rejections;
}
static void infix_while_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned infix while context rejected valid source");
    Program *p = compile(ctx, "main:()->int;main=do{var n=0;while (let k=n;in k)+1<4:do{n++;}"
        "while(false)+let k:int=42;in k;return n+39;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void infix_while_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{var n=0;while (n)+1:do{}return 42;};",
        "main:()->int;main=do{var n=0;while (n)<3 do{n++;}return 42;};",
        "main:()->int;main=do{var n=0;while (n)+1<4:do ;return 42;};",
        "main:()->int;main=do{while(false)+42"
    };
    Context *ctx = context("infix-while-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            infix_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("infix while rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "infix-while-recovery";
            infix_while_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Grouped field/index/update conditions share an independent bounded loop model. */
static void postfix_while_cases(void) {
    random_state = UINT32_C(0x504f5357);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, limit = random_number(7), skip = random_number(limit + 2), stop = random_number(limit + 2);
        int32_t weight = (int32_t)random_number(20) + 1, expected = 0;
        unsigned final = 0; bool stopped = false;
        for (unsigned value = 1; value <= limit; ++value) {
            final = value;
            if (value == skip) continue;
            expected += (int32_t)value * weight;
            if (value == stop) { stopped = true; break; }
        }
        unsigned checks = final + !stopped;
        int32_t cell = form == 3 ? (int32_t)(limit - final) - !stopped
            : (int32_t)final + ((form == 2 || form == 4 || form == 5) && !stopped);
        postfix_while_forms |= 1u << form;
        source_length = 0;
        append("Box=record{value:int;ready:bool;text:string;};static int checks=0;"
            "peek:Box->Box;peek=b:do{checks++;return b;};index:int->int;index=n:do{checks++;return n;};"
            "zero:()->int;zero=do{checks++;return 0;};bound:()->int;bound=do{checks++;return %u;};"
            "text:()->string;text=do{checks++;return \"%.*s\";};main:()->int;main=do{var sum=0;",
            form == 3 ? 0 : limit, (int)limit, "abcdef");
        if (form == 0 || form == 4 || form == 7)
            append("var b=Box{value=0;ready=%s;text=\"%.*s\";};", limit ? "true" : "false", (int)limit, "abcdef");
        if (form == 1) append("bool flags[%u];for(int j=0;j<%u;j++)flags[j]=true;", limit + 1, limit);
        if (form == 5) append("int counts[1];");
        if (form == 1 || form == 2 || form == 3 || form == 6 || form == 7) append("var i=%u;", form == 3 ? limit : 0);
        append("while ");
        if (form == 0) append("(peek b).ready");
        else if (form == 1) append("(flags)[index i]");
        else if (form == 2) append("(i)++<bound ()");
        else if (form == 3) append("(i)-- >bound ()");
        else if (form == 4) append("(b).value++<bound ()");
        else if (form == 5) append("(counts)[zero ()]++<%u", limit);
        else if (form == 6) append("(text ()).length>i");
        else append("(peek b).text.length>i");
        append(":do{");
        if (form == 0) append("b.value++;b.ready=b.value<%u;var n=b.value;", limit);
        else if (form == 1 || form == 6 || form == 7) append("i++;var n=i;");
        else if (form == 2) append("var n=i;");
        else if (form == 3) append("var n=%u-i;", limit);
        else if (form == 4) append("var n=b.value;");
        else append("var n=counts[0];");
        append("if(n==%u)continue;sum=sum+n*%d;if(n==%u)break;}", skip, weight, stop);
        const char *observed = form == 0 || form == 4 ? "b.value" : form == 5 ? "counts[0]" : "i";
        append("if(%s!=%d||checks!=%u)1/0;return sum;};", observed, cell, checks);
        ++postfix_while_programs; semantic_case(expected, 0);
    }
    if (postfix_while_forms != 255) failed("postfix while model missed a field/index/update form");
}
static void postfix_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid postfix while was accepted"); }
    if (ctx->status != 65) failed("postfix while rejection returned an unexpected status");
    ++postfix_while_rejections;
}
static void postfix_while_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned postfix while context rejected valid source");
    Program *p = compile(ctx, "Box=record{value:int;};main:()->int;main=do{var b=Box{value=0;};"
        "while (b).value++<3:do{}bool flags[1];while (flags)[0]:do{return 0;}return b.value+38;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void postfix_while_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{const int n=0;while (n)++<3:do{}return 42;};",
        "main:()->int;main=do{int a[1];while (a)[0<3:do{}return 42;};",
        "Box=record{ready:bool;};main:()->int;main=do{var b=Box{ready=true;};while (b).missing:do{}return 42;};",
        "Box=record{ready:bool;};main:()->int;main=do{var b=Box{ready=true;};while (b).ready:do ;return 42;};"
    };
    Context *ctx = context("postfix-while-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            postfix_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("postfix while rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "postfix-while-recovery";
            postfix_while_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Grouped callees retain complete arity and eager argument/predicate effects. */
static void call_while_cases(void) {
    random_state = UINT32_C(0x43414c57);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, limit = random_number(7), cap = form == 5 ? 0 : limit;
        unsigned skip = random_number(limit + 2), stop = random_number(limit + 2);
        int32_t weight = (int32_t)random_number(20) + 1, expected = 0;
        unsigned final = 0; bool stopped = false;
        for (unsigned value = 1; value <= cap; ++value) {
            final = value;
            if (value == skip) continue;
            expected += (int32_t)value * weight;
            if (value == stop) { stopped = true; break; }
        }
        unsigned checks = final + !stopped;
        call_while_forms |= 1u << form;
        source_length = 0;
        append("Box=record{ready:bool;};static int n=0;static int checks=0;static int seq=0;"
            "left:int->int;left=value:do{seq=seq*10+1;return value;};"
            "right:()->int;right=do{seq=seq*10+2;return %u;};"
            "below:int->int->bool;below=value:bound:do{checks++;return value<bound;};"
            "ordered:int->int->bool;ordered=value:bound:do{if(seq!=12)1/0;seq=0;checks++;return value<bound;};"
            "ready:()->bool;ready=do{checks++;return n<%u;};"
            "flag:bool->bool;flag=enabled:do{checks++;return enabled&&n<%u;};"
            "int_ready:int->bool;int_ready=value:do{checks++;return value<%u;};"
            "box_ready:Box->bool;box_ready=b:do{checks++;return b.ready;};"
            "main:()->int;main=do{var sum=0;while ", limit, limit, limit, limit);
        if (form == 0) append("(below) n %u", limit);
        else if (form == 1) append("((ordered)) (left n) (right ())");
        else if (form == 2) append("(ready) ()");
        else if (form == 3) append("(flag) (let next:bool=n<%u;in next)", limit);
        else if (form == 4) append("(flag) true");
        else if (form == 5) append("(flag) false");
        else if (form == 6) append("(int_ready) int(byte(n))");
        else append("(box_ready) Box{ready=n<%u;}", limit);
        append(":do{n++;if(n==%u)continue;sum=sum+n*%d;if(n==%u)break;}"
            "if(n!=%u||checks!=%u||seq!=0)1/0;return sum;};", skip, weight, stop, final, checks);
        ++call_while_programs; semantic_case(expected, 0);
    }
    if (call_while_forms != 255) failed("grouped-call while model missed an argument or arity form");
}
static void call_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid grouped-call while was accepted"); }
    if (ctx->status != 65) failed("grouped-call while rejection returned an unexpected status");
    ++call_while_rejections;
}
static void call_while_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned grouped-call while context rejected valid source");
    Program *p = compile(ctx, "check:int->bool;check=n:n<3;main:()->int;main=do{var n=0;"
        "while (check) n:do{n++;}while(false)int unused=42;return n+39;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void call_while_recovery(void) {
    static const char *const invalid[] = {
        "below:int->int->bool;below=n:bound:n<bound;main:()->int;main=do{while (below) 0:do{}return 42;};",
        "check:int->bool;check=n:n<3;main:()->int;main=do{while (if true then check else check) 0:do{}return 42;};",
        "check:int->bool;check=n:n<3;main:()->int;main=do{while (check) 0:do ;return 42;};",
        "ping:()->int;ping=42;main:()->int;main=do{while(false)ping ("
    };
    Context *ctx = context("call-while-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            call_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("grouped-call while rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "call-while-recovery";
            call_while_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Constructor fields run in written order, including the final false condition. */
static void record_while_cases(void) {
    random_state = UINT32_C(0x52454357);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, limit = random_number(7);
        unsigned skip = random_number(limit + 2), stop = random_number(limit + 2);
        int32_t weight = (int32_t)random_number(20) + 1, expected = 0;
        unsigned final = 0; bool stopped = false;
        for (unsigned value = 1; value <= limit; ++value) {
            final = value;
            if (value == skip) continue;
            expected += (int32_t)value * weight;
            if (value == stop) { stopped = true; break; }
        }
        unsigned checks = final + !stopped, order = form == 1 || form == 5 ? 21 : 12;
        record_while_forms |= 1u << form;
        source_length = 0;
        append("Box=record{count:int;ready:bool;};struct Legacy{int count;bool ready;};"
            "Text=record{count:int;value:string;};static int calls=0;static int seq=0;"
            "mark:int->int;mark=tag:do{calls++;seq=seq*10+tag;return tag;};"
            "main:()->int;main=do{var n=0;var sum=0;while ");
        if (form == 0) append("(Box){count=mark 1;ready=(mark 2)==2&&n<%u;}.ready", limit);
        else if (form == 1) append("(Box){ready=(mark 2)==2&&n<%u;count=mark 1;}.ready", limit);
        else if (form == 2) append("((Box)){count=mark 1;ready=(let value:bool=(mark 2)==2&&n<%u;in value);}.ready", limit);
        else if (form == 3) append("(Box){count=0;ready=(let inner=Box{count=mark 1;ready=(mark 2)==2&&n<%u;};in inner.ready);}.ready", limit);
        else if (form == 4) append("(Legacy){mark 1,(mark 2)==2&&n<%u}.ready", limit);
        else if (form == 5) append("(Legacy){ready=(mark 2)==2&&n<%u;count=mark 1;}.ready", limit);
        else if (form == 6) append("(Text){count=mark 1;value=(if (mark 2)==2&&n<%u then \"*\" else \"\");}.value.length>0", limit);
        else append("(Text){count=mark 1;value=(if (mark 2)==2&&n<%u then \"*\" else \"\\0\");}.value[0]!=byte(0)", limit);
        append(":do{if(seq!=%u)1/0;seq=0;n++;if(n==%u)continue;sum=sum+n*%d;if(n==%u)break;}"
            "if(n!=%u||calls!=%u||seq!=%u)1/0;return sum;};",
            order, skip, weight, stop, final, checks * 2, stopped ? 0 : order);
        ++record_while_programs; semantic_case(expected, 0);
    }
    if (record_while_forms != 255) failed("record while model missed a constructor or field form");
}
static void record_while_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid record while was accepted"); }
    if (ctx->status != 65) failed("record while rejection returned an unexpected status");
    ++record_while_rejections;
}
static void record_while_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned record while context rejected valid source");
    Program *p = compile(ctx, "Box=record{ready:bool;};main:()->int;main=do{var n=0;"
        "while (Box){ready=(let inner=Box{ready=n<3;};in inner.ready);}.ready:do{n++;}"
        "while(false){}while false:do{}return n+39;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void record_while_recovery(void) {
    static const char *const invalid[] = {
        "Box=record{ready:bool;};main:()->int;main=do{while (Box){ready=42;}.ready:do{}return 42;};",
        "Box=record{ready:bool;};main:()->int;main=do{while (Box){ready=false;ready=true;}.ready:do{}return 42;};",
        "Box=record{ready:bool;};main:()->int;main=do{while (Box){ready=false;}.ready:do ;return 42;};",
        "Box=record{ready:bool;};main:()->int;main=do{while (Box){ready=false;"
    };
    Context *ctx = context("record-while-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            record_while_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("record while rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "record-while-recovery";
            record_while_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Unit calls own their result tail; nonempty applications still own argument tails. */
static void unit_postfix_cases(void) {
    random_state = UINT32_C(0x554e4954);
    static const int32_t octets[] = {42, 97, 98};
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, index = random_number(3), limit = random_number(7), width = random_number(7);
        int32_t value = (int32_t)random_number(41) - 20, bias = (int32_t)random_number(21) - 10;
        int32_t weight = (int32_t)random_number(20) + 1, expected;
        unsigned calls = 1, indices = form == 3 || form == 4, order = form >= 3 && form <= 5 ? 12 : 1;
        source_length = 0; unit_postfix_forms |= 1u << form;
        append("Box=record{x:int;ready:bool;text:string;};static int calls=0;static int indices=0;static int seq=0;"
            "make:()->Box;make=do{calls++;seq=seq*10+1;return Box{x=%d;ready=calls<=%u;text=\"*ab\";};};"
            "text:()->string;text=do{calls++;seq=seq*10+1;return \"*ab\";};"
            "offset:()->int;offset=do{indices++;seq=seq*10+2;return %u;};"
            "take:int->int;take=x:do{seq=seq*10+2;return x+(%d);};"
            "upper:()->Box;upper=do{calls++;seq=seq*10+2;return Box{x=%d;ready=false;text=\"\";};};"
            "main:()->int;main=do{var result=0;", value, limit, index, bias, value + (int32_t)width);
        if (form == 0) { append("result=make ().x;"); expected = value; }
        else if (form == 1) { append("result=((make)) ().x;"); expected = value; }
        else if (form == 2) { append("result=make ().text.length+(%d);", bias); expected = 3 + bias; }
        else if (form == 3) { append("result=int(text ()[offset ()]);"); expected = octets[index]; }
        else if (form == 4) { append("result=int(make ().text[offset ()]);"); expected = octets[index]; }
        else if (form == 5) { append("result=take (make ().x);"); expected = value + bias; }
        else if (form == 6) {
            append("var n=0;while (make) ().ready:do{if(seq!=1)1/0;seq=0;n++;}result=n*%d;", weight);
            expected = (int32_t)limit * weight; calls = limit + 1;
        } else {
            append("for i in make ().x..upper ().x:do{result=result+%d;}", weight);
            expected = (int32_t)width * weight; calls = 2; order = 12;
        }
        append("if(calls!=%u||indices!=%u||seq!=%u)1/0;return result;};", calls, indices, order);
        ++unit_postfix_programs; semantic_case(expected, 0);
    }
    if (unit_postfix_forms != 255) failed("unit-call postfix model missed a result or loop form");
}
static void unit_postfix_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid unit-call postfix was accepted"); }
    if (ctx->status != 65) failed("unit-call postfix rejection returned an unexpected status");
    ++unit_postfix_rejections;
}
static void unit_postfix_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned unit-call postfix context rejected valid source");
    Program *p = compile(ctx, "Box=record{x:int;};make:()->Box;make=Box{x=42;};"
        "main:()->int;main=do{while(false){}while false:do{}return make ().x;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void unit_postfix_recovery(void) {
    static const char *const invalid[] = {
        "one:()->int;one=42;main:()->int;main=one ().missing;",
        "text:()->string;text=\"*\";main:()->int;main=int(text ()[true]);",
        "Box=record{x:int;};make:()->Box;make=Box{x=42;};main:()->int;main=make ().x++;",
        "text:()->string;text=\"*\";main:()->int;main=int(text ()["
    };
    Context *ctx = context("unit-postfix-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            unit_postfix_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("unit-call postfix rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "unit-postfix-recovery";
            unit_postfix_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* Discarded conditionals still evaluate their condition and exactly one branch. */
static void conditional_statement_cases(void) {
    random_state = UINT32_C(0x49465354);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, bound = random_number(7), parity = random_number(2);
        bool selected = random_number(2) != 0;
        int32_t yes = (int32_t)random_number(41) - 20, no = (int32_t)random_number(41) - 20;
        int32_t expected = selected ? yes : no;
        unsigned checks = 1, left = selected, right = !selected, order = selected ? 12 : 13;
        conditional_statement_forms |= 1u << form; source_length = 0;
        append("Box=record{ready:bool;};static int checks=0;static int left=0;static int right=0;static int seq=0;"
            "check:bool->bool;check=flag:do{checks++;seq=seq*10+1;return flag;};"
            "yes:int->int;yes=value:do{left++;seq=seq*10+2;return value;};"
            "no:int->int;no=value:do{right++;seq=seq*10+3;return value;};"
            "text:()->string;text=do{checks++;seq=seq*10+1;return if %s then \"*\" else \"\";};"
            "main:()->int;main=do{var out=0;var flag=false;", selected ? "true" : "false");
        if (form == 6) {
            expected = 0; left = right = 0; checks = bound; order = 0;
            for (unsigned i = 0; i < bound; ++i) {
                if (i % 2 == parity) { expected += yes; ++left; } else { expected += no; ++right; }
            }
            append("for i in 0..%u:do{if (check) (i%%2==%u) then out=out+yes (%d) else out=out+no (%d);"
                "if(seq!=(if i%%2==%u then 12 else 13))1/0;seq=0;}", bound, parity, yes, no, parity);
        } else {
            append("if ");
            if (form == 0) append("check %s", selected ? "true" : "false");
            else if (form == 1 || form == 7) append("(check) %s", selected ? "true" : "false");
            else if (form == 2) append("(let decision:bool=%s;in check decision)", selected ? "true" : "false");
            else if (form == 3) append("(Box){ready=check %s;}.ready", selected ? "true" : "false");
            else if (form == 4) append("(text ()).length==1");
            else append("(flag)=check %s", selected ? "true" : "false");
            if (form == 7) append(" then Box{ready=(out=yes (%d))==%d;} else Box{ready=(out=no (%d))==%d;};", yes, yes, no, no);
            else append(" then out=yes (%d) else out=no (%d);", yes, no);
            if (form == 5) append("if(flag!=%s)1/0;", selected ? "true" : "false");
        }
        append("if(checks!=%u||left!=%u||right!=%u||seq!=%u)1/0;return out;};", checks, left, right, order);
        ++conditional_statement_programs; semantic_case(expected, 0);
    }
    if (conditional_statement_forms != 255) failed("conditional statement model missed a condition or branch form");
}
static void conditional_statement_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid conditional statement was accepted"); }
    if (ctx->status != 65) failed("conditional statement rejection returned an unexpected status");
    ++conditional_statement_rejections;
}
static void conditional_statement_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned conditional statement context rejected valid source");
    Program *p = compile(ctx, "main:()->int;main=do{var n=0;if(false)+if true then 1 else 0;"
        "if (n)+1==1 then n=42 else n=0;return n;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void conditional_statement_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{if true then 42;return 42;};",
        "main:()->int;main=do{if true then 42 else false;return 42;};",
        "main:()->int;main=do{const int n=42;if false then n=0 else n=42;return n;};",
        "main:()->int;main=do{if(false){"
    };
    Context *ctx = context("conditional-statement-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            conditional_statement_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("conditional statement rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "conditional-statement-recovery";
            conditional_statement_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
/* An indexed argument is evaluated once at runtime, never as an array extent. */
static void indexed_call_cases(void) {
    random_state = UINT32_C(0x494e4458);
    static const int32_t octets[] = {42, 97, 98};
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, bound = random_number(7), start = form == 1 ? random_number(3) : 0;
        int32_t value = (int32_t)random_number(41) - 20, expected = value;
        unsigned calls = 1, reads = form == 0, index = start + (form != 0), sequence = form == 0 ? 12 : 2;
        source_length = 0; indexed_call_forms |= 1u << form;
        append("Count=alias int;static int seen=0;static int calls=0;static int reads=0;static int sequence=0;"
            "main:()->int;main=do{Count values[8];");
        for (unsigned n = 0; n < 8; ++n) append("values[%u]=%d;", n, value + (int32_t)n);
        append("var index=%u;", start);
        if (form == 0) append("consume values[offset ()];");
        else if (form == 1) { append("var text=\"*ab\";consume text[index++];"); expected = octets[start]; }
        else if (form == 2) append("q::consume values[index++]+0;");
        else if (form == 3) append("Count scratch[1];scratch[0]=values[0];consume scratch[index++];");
        else if (form == 4) append("for(discard values[index++];false;){}");
        else if (form == 5) {
            append("while(index<%u)discard values[index++];", bound);
            calls = index = bound; expected = 0; sequence = 0;
            for (unsigned n = 0; n < bound; ++n) { expected += value + (int32_t)n; sequence = sequence * 10 + 2; }
        } else if (form == 6) { append("pair values[index++] 2;"); expected += 2; }
        else append("consume values[index++]++;");
        append("if(calls!=%u||reads!=%u||index!=%u||sequence!=%u||values[0]!=%d)1/0;return seen;};"
            "consume:int->int;consume=value:do{calls++;sequence=sequence*10+2;seen=seen+value;return value;};"
            "consume:byte->int;consume=value:do{calls++;sequence=sequence*10+2;seen=seen+int(value);return int(value);};"
            "discard:int->void;discard=value:do{calls++;sequence=sequence*10+2;seen=seen+value;};"
            "pair:int->int->int;pair=value:bias:do{calls++;sequence=sequence*10+2;seen=seen+value+bias;return seen;};"
            "offset:()->int;offset=do{reads++;sequence=sequence*10+1;return 0;};"
            "q=namespace{pub consume:int->int;consume=value:do{calls++;sequence=sequence*10+2;seen=seen+value;return value;};};",
            calls, reads, index, sequence, value + (form == 7));
        ++indexed_call_programs; semantic_case(expected, 0);
    }
    if (indexed_call_forms != 255) failed("indexed-call model missed a statement or initializer form");
}
static void indexed_call_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid indexed-call statement was accepted"); }
    if (ctx->status != 65) failed("indexed-call rejection returned an unexpected status");
    ++indexed_call_rejections;
}
static void indexed_call_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned indexed-call context rejected valid source");
    Program *p = compile(ctx, "Count=alias int;static int seen=0;main:()->int;main=do{Count values[1];values[0]=42;"
        "consume values[0];return seen;};consume:int->void;consume=value:do{seen=seen+value;};");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void indexed_call_recovery(void) {
    static const char *const invalid[] = {
        "consume:int->int->int;consume=a:b:a+b;main:()->int;main=do{int a[1];consume a[0];return 42;};",
        "consume:int->int;consume=value:value;main:()->int;main=do{const int a[1];consume a[0]++;return 42;};",
        "consume:int->int;consume=value:value;main:()->int;main=do{consume missing[0];return 42;};",
        "consume:int->int;consume=value:value;main:()->int;main=do{int a[1];consume a["
    };
    Context *ctx = context("indexed-call-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            indexed_call_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("indexed-call rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "indexed-call-recovery";
            indexed_call_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
static void var_parameter_reject(Context *ctx, unsigned form) {
    static const char *const types[] = { "int", "bool", "byte", "string", "Count", "Box", "Kind", "n::Count" };
    source_length = 0;
    append("Count=alias int;Box=record{x:int;};Kind=enum{On;};n=namespace{pub Count=alias int;};int bad(");
    if (form / 8) append("int first,");
    append("var value:%s){return 42;}int main(){return 42;}", types[form % 8]);
    if (!setjmp(ctx->failure)) { (void)compile(ctx, source); failed("name-first var leaked into C parameters"); }
    if (ctx->status != 65) failed("var-parameter rejection returned an unexpected status");
}
static void var_parameter_success(Context *ctx, int32_t initial, int32_t delta, int32_t increment, unsigned bound, bool reverse) {
    char helper[256], body[512];
    (void)snprintf(helper, sizeof(helper), "int take(%sCount value){return let var copy=value;in copy+(%d);}", reverse ? "const " : "", delta);
    (void)snprintf(body, sizeof(body), "main:()->int;main=do{var total:Count=%d;"
        "for(var i:int=0;i<%u;i++){total=total+(%d);}return take total;};", initial, bound, increment);
    source_length = 0; append("Count=alias int;%s%s", reverse ? body : helper, reverse ? helper : body);
    if (setjmp(ctx->failure)) failed("cleaned var-parameter context rejected typed C parameters or Nix locals");
    ++programs;
    Program *p = compile(ctx, source);
    int32_t expected = initial + (int32_t)bound * increment + delta;
    run_expected(p, expected, 0); run_expected(roundtrip(ctx, p), expected, 0);
}
static void var_parameter_cases(void) {
    random_state = UINT32_C(0x5650524d);
    Context *ctx = context("var-parameter-recovery");
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t initial = (int32_t)random_number(101) - 50, delta = (int32_t)random_number(41) - 20;
        int32_t increment = (int32_t)random_number(11) - 5;
        unsigned bound = random_number(7);
        var_parameter_reject(ctx, test % 16); cleanup(ctx);
        if (ctx->allocated || ctx->allocations) failed("var-parameter rejection could not be cleaned up");
        memset(ctx, 0, sizeof(*ctx)); ctx->filename = "var-parameter-recovery";
        var_parameter_success(ctx, initial, delta, increment, bound, test % 2 != 0); cleanup(ctx);
        ++var_parameter_models;
    }
    dispose(ctx);
}
static void manifest_prefix_write(const char *prefix) {
    FILE *file = fopen("build/fuzz-prefix-manifest.json", "w");
    if (!file) failed("cannot create manifest-prefix fixture");
    int result = fprintf(file, "{\"version\":1,\"package\":\"fuzz\",\"module_roots\":["
        "{\"package\":\"fuzz\",\"prefix\":\"app\",\"path\":\".\"},"
        "{\"package\":\"fuzz\",\"prefix\":\"%s\",\"path\":\".\"}],\"dependencies\":[]}", prefix);
    if (fclose(file) || result < 0) failed("cannot write manifest-prefix fixture");
}
static void manifest_prefix_reject(Context *ctx, const char *prefix) {
    manifest_prefix_write(prefix);
    if (!setjmp(ctx->failure)) {
        (void)read_manifest(ctx, "build/fuzz-prefix-manifest.json");
        failed("manifest prefix accepted source trivia");
    }
    if (ctx->status != 65) failed("manifest-prefix rejection returned an unexpected status");
}
static void manifest_prefix_success(Context *ctx, unsigned test, int32_t a, int32_t b) {
    char prefix[96], expected[96];
    (void)snprintf(expected, sizeof(expected), "probe_%u.branch_%u", test, test + 1);
    (void)snprintf(prefix, sizeof(prefix), test % 2 ? "\\u0070robe_%u.branch_%u" : "probe_%u.branch_%u", test, test + 1);
    manifest_prefix_write(prefix);
    if (setjmp(ctx->failure)) failed("cleaned manifest-prefix context rejected valid manifest/source");
    ModuleConfig *config = read_manifest(ctx, "build/fuzz-prefix-manifest.json");
    Token actual = config->roots->next->prefix;
    if (actual.length != strlen(expected) || memcmp(actual.text, expected, actual.length))
        failed("manifest prefix did not preserve its decoded canonical name");
    source_length = 0; append("main:()->int;main=(%d)+(%d);", a, b);
    ++programs;
    Program *p = compile(ctx, source);
    run_expected(p, a + b, 0); run_expected(roundtrip(ctx, p), a + b, 0);
}
static void manifest_prefix_cases(void) {
    static const char *const invalid[] = {
        "probe# ignored", "probe// ignored", "probe/* ignored */", " probe", "probe ", "probe\\t",
        "probe\\n", "probe\\r", "probe .branch", "probe. branch", "probe.# ignored\\nbranch",
        "probe./* ignored */branch", "probe\\u0023 ignored", "probe\\u0020.branch",
        "probe\\u002f\\u002f ignored", "probe\\u002f* ignored */"
    };
    random_state = UINT32_C(0x50524658);
    Context *ctx = context("manifest-prefix-recovery");
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t a = (int32_t)random_number(1001) - 500, b = (int32_t)random_number(1001) - 500;
        manifest_prefix_reject(ctx, invalid[test % (sizeof(invalid) / sizeof(*invalid))]); cleanup(ctx);
        if (ctx->allocated || ctx->allocations) failed("manifest-prefix rejection could not be cleaned up");
        memset(ctx, 0, sizeof(*ctx)); ctx->filename = "manifest-prefix-recovery";
        manifest_prefix_success(ctx, test, a, b); cleanup(ctx);
        ++manifest_prefix_models;
    }
    dispose(ctx);
    if (remove("build/fuzz-prefix-manifest.json")) failed("cannot remove manifest-prefix fixture");
}
static void signature_scope_cases(void) {
    random_state = UINT32_C(0x53494753);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8;
        int32_t a = (int32_t)random_number(41) - 20, b = (int32_t)random_number(41) - 20;
        int32_t expected = a + b;
        source_length = 0; signature_scope_forms |= 1u << form;
        if (form == 0) append("Count=alias int;sum:Count->Count->Count;sum=Count:b:Count+b;main:()->int;main=sum (%d) (%d);", a, b);
        else if (form == 1) append("types=namespace{pub Count=alias int;};sum:types::Count->types::Count->int;sum=types:b:types+b;"
            "main:()->int;main=sum (%d) (%d);", a, b);
        else if (form == 2) append("Box=record{x:int;};sum:Box->Box->int;sum=Box:b:do{Box.x=Box.x+b.x;return Box.x;};"
            "main:()->int;main=do{var first=Box{x=%d;};var out=sum first Box{x=%d;};return if first.x==%d then out else 1/0;};", a, b, a);
        else if (form == 3) {
            expected = test % 3 ? a : b;
            append("Kind=enum{Off;On;};pick:Kind->Kind->int;pick=Kind:b:if Kind==b then %d else %d;"
                "main:()->int;main=pick Kind::Off Kind::%s;", a, b, test % 3 ? "Off" : "On");
        } else if (form == 4) {
            expected = a + 4;
            append("Text=alias string;sum:Text->Text->int;sum=Text:b:Text.length+b.length+(%d);main:()->int;main=sum \"abc\" \"*\";", a);
        } else if (form == 5) {
            a = (int32_t)random_number(256); b = (int32_t)random_number(256); expected = a + b;
            append("Octet=alias byte;sum:Octet->Octet->int;sum=Octet:b:int(Octet)+int(b);main:()->int;main=sum (byte(%d)) (byte(%d));", a, b);
        } else if (form == 6) {
            bool first = random_number(2) != 0, last = random_number(2) != 0;
            expected = first && last ? a : b;
            append("Flag=alias bool;pick:Flag->Flag->int;pick=Flag:b:if Flag&&b then %d else %d;main:()->int;main=pick %s %s;",
                a, b, first ? "true" : "false", last ? "true" : "false");
        } else {
            int32_t c = (int32_t)random_number(41) - 20; expected += c;
            append("t=namespace{pub Count=alias int;};sum:t::Count->t::Count->t::Count->int;sum=t:b:c:t+b+c;"
                "main:()->int;main=sum (%d) (%d) (%d);", a, b, c);
        }
        ++signature_scope_programs; semantic_case(expected, 0);
    }
    if (signature_scope_forms != 255) failed("signature-scope model missed a type or qualification form");
}
static void signature_scope_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid signature-scope source was accepted"); }
    if (ctx->status != 65) failed("signature-scope rejection returned an unexpected status");
    ++signature_scope_rejections;
}
static void signature_scope_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned signature-scope context rejected valid source");
    Program *p = compile(ctx, "Count=alias int;sum:Count->Count->int;sum=Count:b:Count+b;main:()->int;main=sum 20 22;");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void signature_scope_recovery(void) {
    static const char *const invalid[] = {
        "Count=alias int;sum:Count->Count->int;sum=Count:Count:42;main:()->int;main=42;",
        "Count=alias int;sum:Count->Count->int;sum=Count:b:do{Count value=42;return value;};main:()->int;main=42;",
        "Count=alias int;sum:Count->Missing->int;sum=Count:b:42;main:()->int;main=42;",
        "using Count=int;int sum(Count Count,Count b){return Count+b;}int main(){return 42;}"
    };
    Context *ctx = context("signature-scope-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            signature_scope_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("signature-scope rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "signature-scope-recovery";
            signature_scope_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
typedef struct { size_t first, last; } CommentRange;
static void hash_comment(CommentRange *ranges, unsigned *count, unsigned form, bool newline) {
    static const char *const payloads[] = { "", " if then else let in do :: -> ; } ] )",
        " /* unterminated", " \"unterminated", " // # nested-looking", " UTF-8: é λ", " \t carriage\r", " module ghost; import missing;" };
    if (*count == 16) failed("hash-comment model range buffer exhausted");
    ranges[*count].first = source_length;
    append("#%s%s", payloads[form % 8], newline ? (form % 2 ? "\r\n" : "\n") : "");
    ranges[(*count)++].last = source_length;
}
static void hash_comment_tokens(const CommentRange *ranges, unsigned count) {
    char control[MAX_INPUT]; memcpy(control, source, source_length + 1);
    for (unsigned n = 0; n < count; ++n) for (size_t at = ranges[n].first; at < ranges[n].last; ++at)
        if (control[at] != '\n' && control[at] != '\r') control[at] = ' ';
    Context *ctx = context("hash-comment-tokens");
    if (setjmp(ctx->failure)) failed("hash comments or padded whitespace failed to lex");
    size_t actual_count, expected_count;
    Token *actual = lex(ctx, source, source_length, &actual_count), *expected = lex(ctx, control, source_length, &expected_count);
    if (actual_count != expected_count) failed("hash comment changed token count");
    for (size_t n = 0; n < actual_count; ++n) {
        if (actual[n].kind != expected[n].kind || actual[n].integer != expected[n].integer ||
            actual[n].line != expected[n].line || actual[n].column != expected[n].column ||
            actual[n].length != expected[n].length || memcmp(actual[n].text, expected[n].text, actual[n].length))
            failed("hash comment changed token data or byte-based source position");
        ++hash_comment_token_checks;
    }
    dispose(ctx);
}
static void hash_comment_cases(void) {
    random_state = UINT32_C(0x48415348);
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned form = test % 8, bound = random_number(7), parity = random_number(2), count = 0;
        bool nix = (test / 8) % 2 != 0;
        int32_t initial = (int32_t)random_number(41) - 20, yes = (int32_t)random_number(41) - 20;
        int32_t no = (int32_t)random_number(41) - 20, expected = initial;
        for (unsigned i = 0; i < bound; ++i) expected += i % 2 == parity ? yes : no;
        CommentRange ranges[16]; source_length = 0; hash_comment_forms |= 1u << form;
        if (form == 0) hash_comment(ranges, &count, form, true);
        append("int"); if (form == 1) hash_comment(ranges, &count, form, true);
        append(" pass(int value){return value;}");
        if (nix) {
            append("main:()"); if (form == 2) hash_comment(ranges, &count, form, true);
            append("->int;main=do{");
        } else {
            append("int"); if (form == 2) hash_comment(ranges, &count, form, true);
            append(" main(){");
        }
        append(nix ? "var total" : "int total"); if (form == 3) hash_comment(ranges, &count, form, true);
        append("=%d;for(int i=0;i<", initial); if (form == 4) hash_comment(ranges, &count, form, true);
        append("%u;i++){if(", bound); if (form == 5) hash_comment(ranges, &count, form, true);
        append("i%%2==%u)total=total+(%d);else total=total+(%d);}", parity, yes, no);
        append("string text=\"a#b\";if(text.length!=3||int(text[1])!=35)1/0;return pass");
        if (form == 6) hash_comment(ranges, &count, form, true);
        append(nix ? "(total);};" : "(total);}");
        hash_comment(ranges, &count, form, false);
        hash_comment_tokens(ranges, count);
        ++hash_comment_programs; semantic_case(expected, 0);
    }
    if (hash_comment_forms != 255) failed("hash-comment model missed a placement form");
}
static void hash_comment_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("invalid hash-comment source was accepted"); }
    if (ctx->status != 65) failed("hash-comment rejection returned an unexpected status");
    ++hash_comment_rejections;
}
static void hash_comment_success(Context *ctx) {
    if (setjmp(ctx->failure)) failed("cleaned hash-comment context rejected valid source");
    Program *p = compile(ctx, "# before definition\nmain:()# signature\n->int;main=do{# body\n"
        "var text=\"#\";return text.length+41;};# EOF");
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void hash_comment_recovery(void) {
    static const char *const invalid[] = {
        "main:()->int;main=do{return 42;# hidden close }",
        "main:()->int;ma# split identifier\nin=42;",
        "main:()->int;main=\"\\#\".length;",
        "main:()-# split arrow\n>int;main=42;"
    };
    Context *ctx = context("hash-comment-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned n = 0; n < sizeof(invalid) / sizeof(*invalid); ++n) {
            hash_comment_reject(ctx, invalid[n]); cleanup(ctx);
            if (ctx->allocated || ctx->allocations) failed("hash-comment rejection could not be cleaned up");
            memset(ctx, 0, sizeof(*ctx)); ctx->filename = "hash-comment-recovery";
            hash_comment_success(ctx); cleanup(ctx);
        }
    }
    dispose(ctx);
}
static void nix_loop_block_reject(Context *ctx, const char *text) {
    if (!setjmp(ctx->failure)) { (void)compile(ctx, text); failed("Nix loop body without a block was accepted"); }
    if (ctx->status != 65) failed("Nix loop block rejection returned an unexpected status");
    ++nix_loop_block_rejections;
}
static void nix_loop_block_success(Context *ctx, const char *text) {
    if (setjmp(ctx->failure)) failed("cleaned loop block context rejected valid source");
    Program *p = compile(ctx, text);
    run_expected(p, 42, 0); run_expected(roundtrip(ctx, p), 42, 0);
}
static void nix_loop_block_recovery(void) {
    static const char *const headers[] = { "while false", "while (false)", "for i in 0..0" };
    static const char *const bodies[] = { "return 0;", ";", "if(false)return 0;", "for(var j=0;j<0;j++);" };
    static const char *const valid[] = {
        "main:()->int;main=do{var n=0;var sum=0;while n<3:do{{sum=sum+14;n++;}}return sum;};",
        "main:()->int;main=do{var n=0;while (n<3):do{{n++;}}return n+39;};",
        "main:()->int;main=do{var sum=0;for i in 0..3:do{{var part=i+13;sum=sum+part;}}return sum;};"
    };
    Context *ctx = context("nix-loop-block-recovery");
    for (unsigned attempt = 0; attempt < 4; ++attempt) {
        for (unsigned header = 0; header < sizeof(headers) / sizeof(*headers); ++header) {
            for (unsigned body = 0; body < sizeof(bodies) / sizeof(*bodies); ++body) {
                source_length = 0;
                append("main:()->int;main=do{%s:do %sreturn 42;};", headers[header], bodies[body]);
                nix_loop_block_reject(ctx, source); cleanup(ctx);
                if (ctx->allocated || ctx->allocations) failed("loop block rejection could not be cleaned up");
                memset(ctx, 0, sizeof(*ctx)); ctx->filename = "nix-loop-block-recovery";
                nix_loop_block_success(ctx, valid[header]); cleanup(ctx);
            }
        }
    }
    dispose(ctx);
}
/* Independent shared-state model, with repeated runs of each source/bytecode program. */
static void static_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t counter = (int32_t)random_number(201) - 100;
        bool flag = random_number(2) != 0;
        int64_t expected = 0;
        source_length = 0;
        append("const int bias=17;static int count=%d+bias-bias;static bool flag=%s;"
               "int bump(int delta){count=count+delta;flag=!flag;return count;}"
               "int pair(int a,int b){return a*3+b;}int main(){int sum=0;", counter, flag ? "true" : "false");
        unsigned operations = 8 + random_number(33);
        for (unsigned n = 0; n < operations; ++n) {
            int32_t value = (int32_t)random_number(201) - 100;
            switch (random_number(8)) {
            case 0:
                append("sum=sum+bump(%d);", value); counter += value; flag = !flag; expected += counter; break;
            case 1: append("sum=sum+count++;"); expected += counter++; break;
            case 2: append("sum=sum+count--;"); expected += counter--; break;
            case 3: append("count=%d;flag=!flag;", value); counter = value; flag = !flag; break;
            case 4:
                append("if(flag)sum=sum+bump(%d);else count=count+2;", value);
                if (flag) { counter += value; flag = false; expected += counter; } else counter += 2;
                break;
            case 5:
                append("sum=sum+bump(bump(%d)-count);", value); counter += value; expected += counter; break;
            case 6:
                append("sum=sum+pair(bump(%d),bump(%d));", value, -value);
                expected += (int64_t)(counter + value) * 3 + counter; break;
            case 7:
                append("bool b%u=flag&&((count=count+%d)>=0);if(b%u)sum++;", n, value, n);
                if (flag) { counter += value; if (counter >= 0) ++expected; }
                break;
            }
        }
        append("if(flag)sum=sum+bias;return sum+count;}");
        expected += counter + (flag ? 17 : 0);
        if (expected < INT32_MIN || expected > INT32_MAX) failed("static model result exceeds int range");
        semantic_case((int32_t)expected, 0);
    }
}

/* Programs live in a separate arena: a caller can clean up a trapped execution and retry. */
static void reuse_execution(Context *ctx, const Program *p, int status) {
    ctx->filename = "static-lifecycle"; ctx->status = 0;
    ++executions;
    if (!setjmp(ctx->failure)) {
        if (execute_program(ctx, p) != 42) failed("static cells were not reset before execution");
    }
    if (ctx->status != status) failed("static lifecycle execution returned an unexpected status");
    if (!status && (ctx->allocated || ctx->allocations)) failed("successful static execution leaked memory");
    cleanup(ctx);
    if (ctx->allocated || ctx->allocations) failed("trapped static execution could not be cleaned up");
}
static void scoped_lifecycle(const char *text) {
    Context *owner = context("scoped-lifecycle-source");
    if (setjmp(owner->failure)) failed("scoped lifecycle program was rejected");
    Program *compiled = compile(owner, text);
    Program *loaded = roundtrip(owner, compiled);
    const Program *versions[] = {compiled, loaded};
    for (unsigned version = 0; version < 2; ++version) {
        const Program *p = versions[version];
        Program recovery = *p;
        recovery.entry = 1;
        verify(owner, &recovery);
        write_bytecode(owner, p, "build/fuzz-roundtrip.lbc");
        size_t before_size;
        const unsigned char *before = read_file(owner, "build/fuzz-roundtrip.lbc", &before_size);
        Context *execution = context("scoped-lifecycle-execution");
        for (unsigned attempt = 0; attempt < 4; ++attempt) {
            reuse_execution(execution, p, 70);
            reuse_execution(execution, &recovery, 0);
            reuse_execution(execution, &recovery, 0);
        }
        dispose(execution);
        write_bytecode(owner, p, "build/fuzz-roundtrip.lbc");
        size_t after_size;
        const unsigned char *after = read_file(owner, "build/fuzz-roundtrip.lbc", &after_size);
        if (after_size != before_size || memcmp(before, after, before_size)) failed("scoped execution changed serialized bytecode");
    }
    dispose(owner);
}
static void static_lifecycle_case(size_t test, const char *trap) {
    source_length = 0;
    append("enum Phase{Start=-7,Done=2147483647};struct Pair{int x;bool ready;Phase phase;byte octet;string text;};"
           "Pair step(Pair p){p.x++;p.phase=Phase::Done;p.octet=byte(0);p.text=\"\";return p;}"
           "static int count=41;static bool ready=true;static Phase phase=Phase::Start;static byte octet=byte(255);static string text=\"start\\0\\xff\";"
           "int descend(int n){count++;if(n>0)return descend(n-1);return count;}"
           "int fail(){Pair p=step(Pair{count,ready,phase,octet,text});count=p.x;phase=p.phase;octet=p.octet;text=p.text;ready=false;%s}"
           "int main(){if(count!=41||!ready||phase!=Phase::Start||octet!=byte(255)||text!=\"start\\0\\xff\")return 1;return fail();}"
           "int recover(){if(count!=41||!ready||phase!=Phase::Start||octet!=byte(255)||text!=\"start\\0\\xff\")return 1;Pair p=step(Pair{count,ready,phase,octet,text});"
           "count=99;phase=p.phase;octet=p.octet;text=p.text;ready=false;return p.x;}", trap);
    ++programs; ++lifecycle_programs;
    fprintf(stderr, "static lifecycle case %zu:\nmodule test;\n%s\n", test, source);
    Context *owner = context("static-lifecycle-source");
    if (setjmp(owner->failure)) failed("static lifecycle program was rejected");
    Program *compiled = compile(owner, source), *loaded = roundtrip(owner, compiled);
    const Program *versions[] = {compiled, loaded};
    for (unsigned version = 0; version < 2; ++version) {
        const Program *p = versions[version];
        Program recovery = *p;
        recovery.entry = L_NONE;
        for (uint32_t j = 0; j < p->function_count; ++j)
            if (!strcmp(p->functions[j].name, "test::recover")) recovery.entry = j;
        verify(owner, &recovery);
        if (p->global_count != 5) failed("static lifecycle program has the wrong cell count");
        IrGlobal initial[5]; memcpy(initial, p->globals, sizeof(initial));
        write_bytecode(owner, p, "build/fuzz-roundtrip.lbc");
        size_t before_size;
        const unsigned char *before = read_file(owner, "build/fuzz-roundtrip.lbc", &before_size);
        Context *execution = context("static-lifecycle");
        for (unsigned attempt = 0; attempt < 4; ++attempt) {
            reuse_execution(execution, p, 70);
            if (memcmp(initial, p->globals, sizeof(initial))) failed("trap mutated the initializer table");
            reuse_execution(execution, &recovery, 0);
            reuse_execution(execution, &recovery, 0);
            if (memcmp(initial, p->globals, sizeof(initial))) failed("return mutated the initializer table");
        }
        dispose(execution);
        write_bytecode(owner, p, "build/fuzz-roundtrip.lbc");
        size_t after_size;
        const unsigned char *after = read_file(owner, "build/fuzz-roundtrip.lbc", &after_size);
        if (after_size != before_size || memcmp(before, after, before_size)) failed("execution changed serialized bytecode");
    }
    dispose(owner);
}
static void static_lifecycle_cases(void) {
    static const char *const traps[] = {
        "return count+2147483647;",
        "count=-2147483648;return -count;",
        "count=0;return 1/count;",
        "count=0;return 1%count;",
        "count=-2147483648;return count/-1;",
        "count=-2147483648;return count%-1;",
        "int data[1];return data[count];",
        "int data[1];data[count]=1;return 0;",
        "return descend(256);",
        "for(int n=0;n<2000000;n++){count++;}return count;",
        "switch(phase){case Phase::Start:return 0;default:return 1/(count-42);}",
        "return int(byte(count+214));",
        "return int(byte(int(octet)-1));",
        "byte data[1];data[0]=octet;return int(data[count]);",
        "return int(text[0]);",
        "text=\"x\";return int(text[count]);",
        "text=\"x\";return int(text[-count]);"
    };
    for (size_t test = 0; test < sizeof(traps) / sizeof(*traps); ++test) static_lifecycle_case(test, traps[test]);
}

typedef struct { int32_t x, y; bool active; } StructModel;
static StructModel struct_change(StructModel p, int32_t delta) {
    p.x += delta; p.y -= delta; p.active = !p.active; return p;
}
static int32_t struct_score(StructModel p) { return p.active ? p.x * 3 + p.y : p.x - p.y * 2; }
static void struct_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        StructModel p = {(int32_t)random_number(201) - 100, (int32_t)random_number(201) - 100, random_number(2) != 0};
        StructModel q = {(int32_t)random_number(201) - 100, (int32_t)random_number(201) - 100, random_number(2) != 0};
        int64_t expected = 0;
        source_length = 0;
        append("struct Pair{int x;bool active;int y;};"
               "Pair change(Pair p,int delta){p.x=p.x+delta;p.y=p.y-delta;p.active=!p.active;return p;}"
               "int score(Pair p){if(p.active)return p.x*3+p.y;return p.x-p.y*2;}"
               "Pair choose(Pair a,Pair b,bool first){if(first)return a;return b;}"
               "int combine(Pair a,int bias,Pair b){return score(a)+bias+score(b);}"
               "Pair walk(Pair p,int n){if(n==0)return p;return walk(change(p,1),n-1);}"
               "int main(){Pair p=Pair{%d,%s,%d};Pair q=Pair{%d,%s,%d};int sum=0;",
               p.x, p.active ? "true" : "false", p.y, q.x, q.active ? "true" : "false", q.y);
        for (unsigned op = 0; op < 24; ++op) {
            int32_t delta = (int32_t)random_number(41) - 20;
            switch (random_number(10)) {
            case 0:
                append("q=change(p,%d);sum=sum+score(q);", delta); q = struct_change(p, delta); expected += struct_score(q); break;
            case 1:
                append("q=p;q.x++;p.y--;sum=sum+score(p)+score(q);"); q = p; ++q.x; --p.y;
                expected += struct_score(p) + struct_score(q); break;
            case 2:
                append("p=q;q=change(q,%d);sum=sum+p.x;", delta); p = q; q = struct_change(q, delta); expected += p.x; break;
            case 3:
                append("p=Pair{q.x++,!q.active,q.y--};sum=sum+score(p)+score(q);");
                p = (StructModel){q.x++, q.y--, !q.active}; expected += struct_score(p) + struct_score(q); break;
            case 4: {
                append("sum=sum+combine(p,p.x++,change(p,%d));", delta);
                StructModel first = p; int32_t bias = p.x++;
                expected += struct_score(first) + bias + struct_score(struct_change(p, delta)); break;
            }
            case 5:
                append("p=choose(p,q,p.active);sum=sum+p.x;"); if (!p.active) p = q; expected += p.x; break;
            case 6:
                append("{const Pair c=change(p,%d);sum=sum+score(c);}", delta); expected += struct_score(struct_change(p, delta)); break;
            case 7: {
                unsigned depth = random_number(4);
                append("p=walk(p,%u);sum=sum+score(p);", depth);
                for (unsigned j = 0; j < depth; ++j) p = struct_change(p, 1);
                expected += struct_score(p); break;
            }
            case 8:
                append("if(p.active&&((q.x=q.x+(%d))>0))sum++;", delta);
                if (p.active) { q.x += delta; if (q.x > 0) ++expected; } break;
            case 9:
                append("{Pair r=(p=q);q.x++;sum=sum+r.x+p.x+q.x;}");
                p = q; ++q.x; expected += p.x * 2 + q.x; break;
            }
        }
        append("return sum+score(p)+score(q);}"); expected += struct_score(p) + struct_score(q);
        if (expected < INT32_MIN || expected > INT32_MAX) failed("struct model result exceeds int range");
        ++struct_programs; semantic_case((int32_t)expected, 0);
    }
}

static unsigned enum_index(const int32_t values[8], int32_t value) {
    for (unsigned n = 0; n < 8; ++n) if (values[n] == value) return n;
    failed("enum model contains an undeclared value");
}
static void enum_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        int32_t base = (int32_t)random_number(41) - 20;
        int32_t values[8] = {base, base + 1, (int32_t)random_number(31) - 15, base, INT32_MAX, INT32_MIN, INT32_MIN + 1, 0};
        int32_t weights[8];
        for (unsigned n = 0; n < 8; ++n) weights[n] = (int32_t)random_number(101) - 50;
        unsigned pi = random_number(8), qi = random_number(8), initial = random_number(8);
        int32_t p = values[pi], q = values[qi], state = values[initial];
        int64_t expected = 0;
        source_length = 0;
        append("enum K{M0=base,M1,M2=%d,M3=base,M4=2147483647,M5=-2147483648,M6,M7=0};const int base=%d;"
               "const K first=K::M%u;static K state=first;struct P{K kind;};"
               "K swap(K k){K old=state;state=k;return old;}int score(K k){switch(k){", values[2], base, initial);
        for (unsigned n = 0; n < 8; ++n)
            if (enum_index(values, values[n]) == n) append("case K::M%u:return %d;", n, weights[n]);
        append("default:return -99;}}K rotate(K k){switch(k){");
        for (unsigned n = 0; n < 8; ++n)
            if (enum_index(values, values[n]) == n) append("case K::M%u:return K::M%u;", n, (n + 1) % 8);
        append("default:return K::M0;}}P change(P p){p.kind=rotate(p.kind);return p;}"
               "int main(){P p=P{K::M%u};P q=P{K::M%u};int sum=0;", pi, qi);
        for (unsigned op = 0; op < 24; ++op) {
            unsigned selected = random_number(8);
            switch (random_number(8)) {
            case 0:
                append("q=change(p);sum=sum+score(p.kind)+score(q.kind);");
                q = values[(enum_index(values, p) + 1) % 8];
                expected += weights[enum_index(values, p)] + weights[enum_index(values, q)]; break;
            case 1:
                append("p.kind=K::M%u;sum=sum+score(p.kind);", selected); p = values[selected];
                expected += weights[enum_index(values, p)]; break;
            case 2: {
                append("sum=sum+score(swap(p.kind))+score(state);");
                int32_t old = state; state = p;
                expected += weights[enum_index(values, old)] + weights[enum_index(values, state)]; break;
            }
            case 3:
                append("if(p.kind==q.kind){q.kind=rotate(q.kind);sum++;}else p=q;");
                if (p == q) { q = values[(enum_index(values, q) + 1) % 8]; ++expected; } else p = q;
                break;
            case 4:
                append("if(p.kind!=K::M%u&&swap(q.kind)==K::M%u)sum=sum+2;", selected, selected);
                if (p != values[selected]) { int32_t old = state; state = q; if (old == values[selected]) expected += 2; }
                break;
            case 5:
                append("{const K k=q.kind;p.kind=k;q=change(q);sum=sum+score(k);}");
                p = q; q = values[(enum_index(values, q) + 1) % 8]; expected += weights[enum_index(values, p)]; break;
            case 6:
                append("{P copy=p;p.kind=rotate(p.kind);sum=sum+score(copy.kind);}");
                expected += weights[enum_index(values, p)]; p = values[(enum_index(values, p) + 1) % 8]; break;
            case 7:
                append("p.kind=swap(q.kind);q.kind=K::M%u;sum=sum+score(p.kind);", selected);
                p = state; state = q; q = values[selected]; expected += weights[enum_index(values, p)]; break;
            }
        }
        append("return sum+score(state)+score(p.kind)+score(q.kind);}");
        expected += weights[enum_index(values, state)] + weights[enum_index(values, p)] + weights[enum_index(values, q)];
        ++enum_programs; semantic_case((int32_t)expected, 0);
    }
}

static void byte_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned length = 2 + random_number(7), data[8] = {0};
        unsigned p = random_number(256), q = random_number(256), cell = random_number(256);
        int32_t sum = 0;
        source_length = 0;
        append("using Octet=byte;struct P{byte b;int guard;};"
               "const Octet initial=byte(%u);static byte cell=initial;"
               "byte swap(byte b){byte old=cell;cell=b;return old;}"
               "P step(P p,int n){p.b=byte((int(p.b)+n)%%256);p.guard=0;return p;}"
               "int pair(byte a,byte b){return int(a)*3+int(b);}"
               "int score(byte b){switch(b){case byte(0):return -1;case byte(255):return 256;default:return int(b);}}"
               "int main(){Octet data[%u];P p=P{byte(%u),42};P q=P{byte(%u),42};int sum=0;", cell, length, p, q);
        for (unsigned op = 0; op < 24; ++op) {
            unsigned index = random_number(length), delta = random_number(256);
            switch (random_number(9)) {
            case 0:
                append("data[%u]=byte(%u);sum=sum+int(data[%u]);", index, delta, index);
                data[index] = delta; sum += (int32_t)delta; break;
            case 1:
                append("q=step(p,%u);sum=sum+int(p.b)+int(q.b);", delta);
                q = (p + delta) % 256; sum += (int32_t)(p + q); break;
            case 2:
                append("sum=sum+pair(swap(p.b),swap(q.b));"); sum += (int32_t)(cell * 3 + p); cell = q; break;
            case 3:
                append("p.b=byte((int(data[%u])+int(cell))%%256);data[%u]=swap(p.b);", index, index);
                p = (data[index] + cell) % 256; data[index] = cell; cell = p; break;
            case 4:
                append("if(p.b!=q.b&&swap(q.b)==byte(%u))sum++;", delta);
                if (p != q) { unsigned old = cell; cell = q; if (old == delta) ++sum; } break;
            case 5:
                append("{P copy=p;p=step(p,%u);sum=sum+int(copy.b);}", delta);
                sum += (int32_t)p; p = (p + delta) % 256; break;
            case 6:
                append("{int i=%u;data[i++]=byte(i);sum=sum+i+int(data[%u]);}", index, index);
                data[index] = index + 1; sum += (int32_t)(2 * (index + 1)); break;
            case 7:
                append("sum=sum+score(data[%u]);", index);
                sum += data[index] == 0 ? -1 : data[index] == 255 ? 256 : (int32_t)data[index]; break;
            case 8:
                append("{const byte keep=p.b;q.b=keep;p.b=byte(%u);sum=sum+int(keep);}", delta);
                q = p; sum += (int32_t)p; p = delta; break;
            }
        }
        append("for(int i=0;i<%u;i++)sum=sum+int(data[i]);return sum+int(p.b)+int(q.b)+int(cell);}", length);
        for (unsigned n = 0; n < length; ++n) sum += (int32_t)data[n];
        sum += (int32_t)(p + q + cell);
        ++byte_programs; semantic_case(sum, 0);
    }
    /* Every representable value and adjacent/outlying boundaries, via runtime calls. */
    for (int32_t n = -2; n <= 257; ++n) {
        source_length = 0;
        append("byte narrow(int n){return byte(n);}int main(){return int(narrow(%d));}", n);
        ++byte_programs; semantic_case(n >= 0 && n <= 255 ? n : 0, n >= 0 && n <= 255 ? 0 : 70);
    }
    static const int32_t extremes[] = {INT32_MIN, INT32_MAX};
    for (unsigned n = 0; n < 2; ++n) {
        source_length = 0; append("int main(){int n=%d;return int(byte(n));}", extremes[n]);
        ++byte_programs; semantic_case(0, 70);
    }
}

typedef struct { unsigned length; unsigned char bytes[16]; } StringModel;
static void string_literal(StringModel s) {
    append("\"");
    for (unsigned n = 0; n < s.length; ++n) append("\\x%02x", s.bytes[n]);
    append("\"");
}
static bool string_model_equal(StringModel a, StringModel b) {
    if (a.length != b.length) return false;
    for (unsigned n = 0; n < a.length; ++n) if (a.bytes[n] != b.bytes[n]) return false;
    return true;
}
static int32_t string_score(StringModel s) {
    int32_t score = (int32_t)s.length;
    for (unsigned n = 0; n < s.length; ++n) score += (int32_t)s.bytes[n] * (int32_t)(n + 1);
    return score;
}
static void string_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        StringModel values[8] = {{0, {0}}, {1, {0}}, {3, {255, 0, 42}}};
        for (unsigned n = 3; n < 7; ++n) {
            values[n].length = 1 + random_number(16);
            for (unsigned j = 0; j < values[n].length; ++j) values[n].bytes[j] = (unsigned char)random_number(256);
        }
        values[7] = values[test % 7];
        unsigned p = random_number(8), q = random_number(8), cell = random_number(8);
        int32_t sum = 0;
        source_length = 0;
        for (unsigned n = 0; n < 8; ++n) { append("const string c%u=", n); string_literal(values[n]); append(";"); }
        append("using Text=string;struct P{Text s;int guard;};static string cell=c%u;"
               "string swap(string s){string old=cell;cell=s;return old;}"
               "P change(P p,string s){p.s=s;p.guard=0;return p;}"
               "int score(string s){int sum=s.length;for(int n=0;n<s.length;n++)sum=sum+int(s[n])*(n+1);return sum;}"
               "int pair(string a,string b){return score(a)*3+score(b);}int index(string s){cell=s;return 0;}"
               "int main(){P p=P{c%u,42};P q=P{c%u,42};int sum=0;", cell, p, q);
        for (unsigned op = 0; op < 24; ++op) {
            unsigned selected = random_number(8);
            switch (random_number(10)) {
            case 0:
                append("q=change(p,c%u);sum=sum+score(p.s)+score(q.s);", selected);
                q = selected; sum += string_score(values[p]) + string_score(values[q]); break;
            case 1:
                append("p.s=c%u;sum=sum+p.s.length;", selected); p = selected; sum += (int32_t)values[p].length; break;
            case 2:
                append("sum=sum+score(swap(p.s))+score(cell);"); sum += string_score(values[cell]) + string_score(values[p]); cell = p; break;
            case 3:
                append("if(p.s==q.s){q.s=c%u;sum++;}else p=q;", selected);
                if (string_model_equal(values[p], values[q])) { q = selected; ++sum; } else p = q;
                break;
            case 4:
                append("if(p.s!=c%u&&swap(q.s)==c%u)sum=sum+2;", selected, selected);
                if (!string_model_equal(values[p], values[selected])) {
                    if (string_model_equal(values[cell], values[selected])) sum += 2;
                    cell = q;
                }
                break;
            case 5:
                append("{const string keep=q.s;p.s=keep;q.s=c%u;sum=sum+score(keep);}", selected);
                p = q; q = selected; sum += string_score(values[p]); break;
            case 6:
                append("{P copy=p;p=change(p,c%u);sum=sum+score(copy.s);}", selected);
                sum += string_score(values[p]); p = selected; break;
            case 7:
                append("p.s=swap(q.s);q.s=c%u;sum=sum+score(p.s);", selected);
                p = cell; cell = q; q = selected; sum += string_score(values[p]); break;
            case 8:
                append("if(cell.length>0)sum=sum+int(cell[index(c%u)]);", selected);
                if (values[cell].length) { sum += values[cell].bytes[0]; cell = selected; } break;
            case 9:
                append("sum=sum+pair(swap(p.s),swap(q.s));");
                sum += string_score(values[cell]) * 3 + string_score(values[p]); cell = q; break;
            }
        }
        append("return sum+score(p.s)+score(q.s)+score(cell);}");
        sum += string_score(values[p]) + string_score(values[q]) + string_score(values[cell]);
        ++string_programs; semantic_case(sum, 0);
    }
    for (unsigned length = 0; length <= 16; ++length) {
        StringModel s = {.length = length};
        for (unsigned j = 0; j < length; ++j) s.bytes[j] = (unsigned char)random_number(256);
        const int32_t indexes[] = {INT32_MIN, -(int32_t)length, -1, 0, (int32_t)length - 1,
                                  (int32_t)length, (int32_t)length + 1, INT32_MAX};
        for (unsigned n = 0; n < sizeof(indexes) / sizeof(*indexes); ++n) {
            source_length = 0;
            append("struct P{string s;};byte read(P p,int n){return p.s[n];}int main(){return int(read(P{");
            string_literal(s); append("},%d));}", indexes[n]);
            bool valid = indexes[n] >= 0 && (uint32_t)indexes[n] < length;
            ++string_programs; semantic_case(valid ? s.bytes[indexes[n]] : 0, valid ? 0 : 70);
        }
    }
}

/* Independent stream state: no VM opcodes, register layout or verifier routines. */
typedef struct {
    unsigned char input[256], output[8192], error[8192];
    size_t length, position, output_length, error_length;
    int32_t sum, visits;
} IoModel;
static int32_t io_read(IoModel *m) {
    return m->position < m->length ? m->input[m->position++] : -1;
}
static void io_write(IoModel *m, const unsigned char *bytes, size_t length, bool error) {
    size_t *used = error ? &m->error_length : &m->output_length;
    unsigned char *output = error ? m->error : m->output;
    if (length > sizeof(m->output) - *used) failed("I/O model exceeds its output buffer");
    memcpy(output + *used, bytes, length); *used += length;
}
static int32_t io_emit(IoModel *m) {
    int32_t value = io_read(m);
    unsigned char byte = value < 0 ? 0 : (unsigned char)value;
    io_write(m, &byte, 1, false); ++m->visits; return byte;
}
static void io_compare(FILE *file, const unsigned char *expected, size_t length, unsigned repeat) {
    rewind(file);
    for (unsigned n = 0; n < repeat; ++n)
        for (size_t j = 0; j < length; ++j)
            if (fgetc(file) != expected[j]) failed("stream bytes differ from independent I/O model");
    if (fgetc(file) != EOF || ferror(file)) failed("stream contains unexpected output or an error");
    if (fseek(file, 0, SEEK_END)) failed("VM did not preserve caller-owned streams");
}
static void io_execute(const Program *p, const IoModel *m, int status) {
    FILE *input = tmpfile(), *output = tmpfile(), *error = tmpfile();
    if (!input || !output || !error) failed("could not create I/O test streams");
    if (fwrite(m->input, 1, m->length, input) != m->length) failed("could not seed I/O input");
    Context *ctx = context("io-model-execution");
    for (unsigned repeat = 1; repeat <= 3; ++repeat) {
        rewind(input); ctx->status = 0; ++executions;
        if (!setjmp(ctx->failure)) {
            if (execute_program_io(ctx, p, input, output, error) != m->sum + m->visits)
                failed("I/O return value differs from independent model");
        }
        if (ctx->status != status) failed("I/O trap status differs from independent model");
        if (!status && ctx->allocated) failed("successful I/O execution leaked memory");
        if (ftell(input) != (long)m->position) failed("I/O input consumption differs from independent model");
        io_compare(output, m->output, m->output_length, repeat);
        io_compare(error, m->error, m->error_length, repeat);
        if (p->globals[0].initial != 0) failed("I/O execution changed initializer metadata");
        cleanup(ctx);
    }
    dispose(ctx); fclose(input); fclose(output); fclose(error);
}
static void io_semantic_case(const IoModel *m, int status) {
    ++programs; ++io_programs;
    fprintf(stderr, "I/O model %zu: input=%zu output=%zu error=%zu status=%d\n%s\n",
            io_programs, m->length, m->output_length, m->error_length, status, source);
    Context *ctx = context("io-model-source");
    if (setjmp(ctx->failure)) failed("I/O model program was rejected");
    Program *p = compile(ctx, source), *loaded = roundtrip(ctx, p);
    io_execute(p, m, status); io_execute(loaded, m, status);
    dispose(ctx);
}
static void io_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        IoModel m = {0};
        m.length = test == 0 ? 256 : test == 1 ? 0 : random_number(257);
        for (size_t n = 0; n < m.length; ++n) m.input[n] = test == 0 ? (unsigned char)n : (unsigned char)random_number(256);
        StringModel strings[4] = {{0, {0}}, {3, {0, 128, 255}}, {1, {10}}, {16, {0}}};
        for (unsigned n = 0; n < strings[3].length; ++n) strings[3].bytes[n] = (unsigned char)random_number(256);
        source_length = 0;
        append("module std.io;pub extern int read_byte();pub extern void write_byte(byte b);"
               "pub extern void write_string(string s);pub extern void write_error(string s);");
        for (unsigned n = 0; n < 4; ++n) { append("const string c%u=", n); string_literal(strings[n]); append(";"); }
        append("static int visits=0;byte take(){int value=read_byte();if(value<0)return byte(0);return byte(value);}"
               "byte emit(byte b){write_byte(b);visits++;return b;}int pair(byte a,byte b){return int(a)*3+int(b);}"
               "string pass(string s){write_error(s);return s;}int main(){int sum=0;");
        for (unsigned op = 0; op < (test < 2 ? 0u : 24u); ++op) {
            unsigned selected = random_number(4), delta = random_number(256);
            switch (random_number(10)) {
            case 0: append("emit(take());"); (void)io_emit(&m); break;
            case 1: {
                append("sum=sum+pair(emit(take()),emit(take()));");
                int32_t a = io_emit(&m), b = io_emit(&m); m.sum += a * 3 + b; break;
            }
            case 2: case 3: {
                bool error = op % 2 != 0;
                append("%s(c%u);", error ? "write_error" : "write_string", selected);
                io_write(&m, strings[selected].bytes, strings[selected].length, error); break;
            }
            case 4:
                append("if(read_byte()==-1)sum=sum+7;else sum=sum+3;"); m.sum += io_read(&m) < 0 ? 7 : 3; break;
            case 5:
                append("{bool a=false&&read_byte()!=-1;bool b=true||read_byte()!=-1;}"); break;
            case 6: {
                append("{int value=read_byte();if(value>=0){write_byte(byte((value+%u)%%256));sum=sum+value;}else sum=sum-1;}", delta);
                int32_t value = io_read(&m);
                if (value < 0) --m.sum;
                else { unsigned char byte = (unsigned char)((value + (int32_t)delta) % 256); io_write(&m, &byte, 1, false); m.sum += value; }
                break;
            }
            case 7:
                append("write_string(pass(c%u));", selected);
                io_write(&m, strings[selected].bytes, strings[selected].length, true);
                io_write(&m, strings[selected].bytes, strings[selected].length, false); break;
            case 8: {
                append("write_byte(byte(%u));", delta); unsigned char byte = (unsigned char)delta; io_write(&m, &byte, 1, false); break;
            }
            case 9: append("sum=sum+read_byte();"); m.sum += io_read(&m); break;
            }
        }
        append("for(;;){int value=read_byte();if(value==-1)break;write_byte(byte(value));sum=sum+value;}"
               "sum=sum+read_byte()+read_byte();");
        for (int32_t value; (value = io_read(&m)) >= 0;) {
            unsigned char byte = (unsigned char)value; io_write(&m, &byte, 1, false); m.sum += value;
        }
        m.sum -= 2;
        int status = test % 4 == 3 ? 70 : 0;
        if (status) append("write_byte(byte(read_byte()));"); // EOF must trap before the write, preserving earlier output.
        append("return sum+visits;}");
        io_semantic_case(&m, status);
    }
}

static void global_array_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES; ++test) {
        unsigned length = 1 + random_number(4);
        int32_t values[4] = {0}, bytes[4] = {0}, sum = 0, visits = 0;
        bool flags[4] = {false};
        source_length = 0;
        append("static int values[%u];static byte bytes[%u];static bool flags[%u];static int guard=17;static int visits=0;"
               "int bump(int i,int d){int old=values[i];values[i]=old+d;visits++;return old;}"
               "int pair(int a,int b){return a*3+b;}int descend(int i,int n){values[i]++;if(n>0)return descend(i,n-1);return values[i];}"
               "int main(){int sum=0;", length, length, length);
        for (unsigned op = 0; op < 24; ++op) {
            unsigned index = random_number(length), other = random_number(length), octet = random_number(256);
            int32_t delta = (int32_t)random_number(41) - 20;
            switch (random_number(13)) {
            case 0: append("values[%u]=%d;", index, delta); values[index] = delta; break;
            case 1: append("sum=sum+values[%u]++;", index); sum += values[index]++; break;
            case 2: append("sum=sum+values[%u]--;", index); sum += values[index]--; break;
            case 3: append("bytes[%u]=byte(%u);", index, octet); bytes[index] = (int32_t)octet; break;
            case 4: append("flags[%u]=!flags[%u];", index, index); flags[index] = !flags[index]; break;
            case 5:
                append("sum=sum+bump(%u,%d);", index, delta); sum += values[index]; values[index] += delta; ++visits; break;
            case 6:
                append("values[%u]=bump(%u,%d);", index, index, delta); ++visits; break; // RHS update is overwritten by the assignment.
            case 7:
                append("{int i=%u;values[i++]=i;sum=sum+i;}", index); values[index] = (int32_t)index + 1; sum += (int32_t)index + 1; break;
            case 8:
                append("values[%u]=values[%u]=%d;", index, other, delta); values[index] = values[other] = delta; break;
            case 9: {
                append("sum=sum+pair(bump(%u,%d),bump(%u,%d));", index, delta, other, -delta);
                int32_t a = values[index]; values[index] += delta;
                int32_t b = values[other]; values[other] -= delta; sum += a * 3 + b; visits += 2; break;
            }
            case 10:
                append("if(flags[%u]&&bump(%u,%d)!=0)sum++;", index, other, delta);
                if (flags[index]) { if (values[other]) ++sum; values[other] += delta; ++visits; } break;
            case 11:
                append("bytes[%u]=byte((int(bytes[%u])+%u)%%256);", index, index, octet);
                bytes[index] = (bytes[index] + (int32_t)octet) % 256; break;
            case 12: {
                unsigned depth = random_number(4);
                append("sum=sum+descend(%u,%u);", index, depth); values[index] += (int32_t)depth + 1; sum += values[index]; break;
            }
            }
            append("if(visits!=%d||guard!=17)return 1;", visits);
            for (unsigned n = 0; n < length; ++n)
                append("if(values[%u]!=%d)return 1;if(bytes[%u]!=byte(%d))return 1;if(flags[%u]!=%s)return 1;",
                       n, values[n], n, bytes[n], n, flags[n] ? "true" : "false");
        }
        append("return sum+visits;}");
        ++global_array_programs; semantic_case(sum + visits, 0);
    }
}
static void global_array_lifecycle(const char *trap) {
    source_length = 0;
    append("static int data[2];static bool flags[2];static byte bytes[2];static int guard=41;"
           "int check(){if(data[1]!=0||flags[0]||bytes[1]!=byte(0)||guard!=41)return 1;return 42;}"
           "int dirty(){data[1]=42;flags[0]=true;bytes[1]=byte(255);guard=99;%s}"
           "int main(){if(check()!=42)return 1;return dirty();}"
           "int recover(){if(check()!=42)return 1;data[0]=42;return data[0];}", trap);
    Context *owner = context("global-array-lifecycle");
    if (setjmp(owner->failure)) failed("global array lifecycle source rejected");
    ++programs; ++global_array_lifecycles;
    Program *p = compile(owner, source), *loaded = roundtrip(owner, p);
    Program *versions[] = {p, loaded};
    for (unsigned n = 0; n < 2; ++n) {
        Program *version = versions[n], recovery = *version;
        for (uint32_t j = 0; j < version->function_count; ++j)
            if (!strcmp(version->functions[j].name, "test::recover")) recovery.entry = j;
        verify(owner, &recovery);
        IrGlobal before[4]; memcpy(before, version->globals, sizeof(before));
        Context *execution = context("global-array-execution");
        for (unsigned attempt = 0; attempt < 4; ++attempt) {
            reuse_execution(execution, version, 70); reuse_execution(execution, &recovery, 0);
        }
        if (memcmp(before, version->globals, sizeof(before))) failed("global array metadata changed across traps/retries");
        dispose(execution);
    }
    dispose(owner);
}
static void global_array_lifecycle_cases(void) {
    static const char *const traps[] = {
        "return data[-1];", "return data[2];", "data[-1]=1;return 0;", "data[2]=1;return 0;",
        "return data[2]++;", "return data[-1]--;", "data[1]=2147483647;return data[1]++;",
        "bytes[0]=byte(-1);return 0;", "return 1/0;", "while(true){}return 0;"
    };
    for (unsigned n = 0; n < sizeof(traps) / sizeof(*traps); ++n) global_array_lifecycle(traps[n]);
}

typedef struct { FILE *input, *output, *error; } TestStreams;
static TestStreams io_array_streams(unsigned mode) {
    TestStreams streams = {
        mode == 0 ? fopen(".", "rb") : tmpfile(),
        mode == 1 || mode == 2 ? fopen("/dev/full", "wb") : tmpfile(),
        mode == 3 || mode == 4 ? fopen("/dev/full", "wb") : tmpfile()
    };
    if (!streams.input || !streams.output || !streams.error) failed("could not open I/O lifecycle streams");
    if (mode != 0) {
        if (fputc(7, streams.input) == EOF) failed("could not seed I/O lifecycle input");
        rewind(streams.input);
    }
    if ((mode == 1 || mode == 2) && setvbuf(streams.output, NULL, mode == 2 ? _IONBF : _IOFBF, BUFSIZ))
        failed("could not configure failing stdout");
    if ((mode == 3 || mode == 4) && setvbuf(streams.error, NULL, mode == 4 ? _IONBF : _IOFBF, BUFSIZ))
        failed("could not configure failing stderr");
    return streams;
}
static void io_array_execution(Context *ctx, const Program *p, TestStreams streams, int status) {
    ctx->filename = "static-buffer-io-execution"; ctx->status = 0;
    ++executions; ++io_array_executions;
    if (!setjmp(ctx->failure)) {
        if (execute_program_io(ctx, p, streams.input, streams.output, streams.error) != 42)
            failed("static buffers or scalar guards were not fresh on I/O retry");
    }
    if (ctx->status != status) failed("unexpected I/O lifecycle status");
    if (!status && (ctx->allocated || ctx->allocations)) failed("successful I/O retry leaked execution memory");
    cleanup(ctx);
    if (ctx->allocated || ctx->allocations) failed("I/O failure cleanup retained execution memory");
}
static void io_array_result(TestStreams streams, unsigned mode) {
    static const unsigned char output[] = {7, 0, 255}, error[] = {255, 0};
    if (mode == 0) {
        if (!ferror(streams.input)) failed("input read failure was not preserved on the caller stream");
    } else if (ftell(streams.input) != 1 || fgetc(streams.input) != EOF || ferror(streams.input))
        failed("I/O retry changed caller input consumption");
    if (mode == 1 || mode == 2) {
        if (!ferror(streams.output)) failed("output failure was not preserved on the caller stream");
    } else io_compare(streams.output, output, mode == 0 ? 0 : sizeof(output), 1);
    if (mode == 3 || mode == 4) {
        if (!ferror(streams.error)) failed("stderr failure was not preserved on the caller stream");
    } else io_compare(streams.error, error, mode == 5 ? sizeof(error) : 0, 1);
    fclose(streams.input); fclose(streams.output); fclose(streams.error);
}
static void io_array_lifecycle(void) {
    static const char text[] =
        "module std.io;pub extern int read_byte();pub extern void write_byte(byte b);"
        "pub extern void write_string(string s);pub extern void write_error(string s);"
        "static byte source[4];static int positions[4];static bool ready[4];static int count=0;static int guard=41;"
        "int consume(){return read_byte();}void emit(byte b){write_byte(b);write_string(\"\\0\\xff\");}"
        "void report(){write_error(\"\\xff\\0\");}"
        "int main(){if(count!=0||guard!=41)return 1;for(int n=0;n<4;n++){"
        "if(source[n]!=byte(0)||positions[n]!=0||ready[n])return 1;"
        "source[n]=byte(n);positions[n]=n+40;ready[n]=true;count++;}guard=99;"
        "int value=consume();emit(byte(value));report();"
        "if(count!=4||guard!=99||source[3]!=byte(3)||positions[3]!=43||!ready[3])return 1;return 42;}";
    Context *owner = context("static-buffer-io-lifecycle");
    if (setjmp(owner->failure)) failed("static-buffer I/O lifecycle source was rejected");
    ++programs; ++io_array_programs;
    Program *p = compile(owner, text), *loaded = roundtrip(owner, p), *versions[] = {p, loaded};
    for (unsigned version = 0; version < 2; ++version) {
        Program *program = versions[version];
        if (program->global_count != 5) failed("unexpected static-buffer I/O metadata");
        IrGlobal initial[5]; memcpy(initial, program->globals, sizeof(initial));
        write_bytecode(owner, program, "build/fuzz-roundtrip.lbc");
        size_t before_size;
        unsigned char *before = read_file(owner, "build/fuzz-roundtrip.lbc", &before_size);
        Context *execution = context("static-buffer-io-execution");
        for (unsigned mode = 0; mode < 5; ++mode) {
            for (unsigned attempt = 0; attempt < 2; ++attempt) {
                fprintf(stderr, "static-buffer I/O lifecycle: version=%u mode=%u retry=%u\n", version, mode, attempt);
                TestStreams failure = io_array_streams(mode);
                io_array_execution(execution, program, failure, 70); io_array_result(failure, mode);
                if (memcmp(initial, program->globals, sizeof(initial))) failed("I/O failure changed static initializer metadata");
                TestStreams success = io_array_streams(5);
                io_array_execution(execution, program, success, 0); io_array_result(success, 5);
                if (memcmp(initial, program->globals, sizeof(initial))) failed("I/O retry changed static initializer metadata");
            }
        }
        dispose(execution);
        write_bytecode(owner, program, "build/fuzz-roundtrip.lbc");
        size_t after_size;
        unsigned char *after = read_file(owner, "build/fuzz-roundtrip.lbc", &after_size);
        if (before_size != after_size || memcmp(before, after, before_size)) failed("I/O failures or retries changed serialized bytecode");
    }
    dispose(owner);
}

/* Enumerate (PC, defined-value set) states instead of using the verifier's meet algorithm. */
enum { GRAPH_REGISTERS = 6, GRAPH_SLOTS = 2, GRAPH_CODE = 13, GRAPH_STATES = 1u << (GRAPH_REGISTERS + GRAPH_SLOTS) };
static bool graph_model(const IrFunction *f) {
    bool seen[GRAPH_CODE][GRAPH_STATES] = {{false}};
    uint32_t queue[GRAPH_CODE * GRAPH_STATES], reachable = 0;
    size_t head = 0, tail = 1;
    queue[0] = 0; seen[0][0] = true;
    while (head < tail) {
        uint32_t state = queue[head++], pc = state / GRAPH_STATES, bits = state % GRAPH_STATES, uses = 0;
        Instruction i = f->code[pc];
        switch (i.op) {
        case OP_LOAD:
            uses = 1u << (GRAPH_REGISTERS + i.a);
            if (i.c) uses |= 1u << i.b;
            break;
        case OP_STORE:
            uses = 1u << i.a;
            if (i.c) uses |= (1u << (GRAPH_REGISTERS + i.dst)) | (1u << i.b);
            break;
        case OP_GLOBAL_STORE: uses = (1u << i.a) | (i.c ? 1u << i.b : 0); break;
        case OP_GLOBAL_LOAD: if (i.c) uses = 1u << i.b; break;
        case OP_ADD: case OP_STRING_INDEX: uses = (1u << i.a) | (1u << i.b); break;
        case OP_WRITE_BYTE: case OP_WRITE_STRING: case OP_WRITE_ERROR:
        case OP_BRANCH: case OP_SWITCH: case OP_RETURN: case OP_TO_BYTE: case OP_TO_INT: case OP_STRING_LENGTH: uses = 1u << i.a; break;
        default: break;
        }
        if ((bits & uses) != uses) return false;
        if (i.op == OP_CONST || i.op == OP_LOAD || i.op == OP_ADD || i.op == OP_GLOBAL_LOAD || i.op == OP_TO_BYTE || i.op == OP_TO_INT ||
            i.op == OP_STRING_LENGTH || i.op == OP_STRING_INDEX || i.op == OP_READ_BYTE) {
            reachable |= 1u << i.dst; bits |= 1u << i.dst;
        }
        if (i.op == OP_CLEAR || (i.op == OP_STORE && !i.c)) bits |= 1u << (GRAPH_REGISTERS + i.dst);
        uint32_t next[3]; unsigned count = 0;
        if (i.op == OP_JUMP) next[count++] = i.a;
        else if (i.op == OP_BRANCH) { next[count++] = i.b; next[count++] = i.c; }
        else if (i.op == OP_SWITCH) {
            if (i.dst != L_NONE) next[count++] = i.dst;
            for (uint32_t j = i.b; j < i.b + i.c; ++j) next[count++] = f->switch_entries[j].target;
        } else if (i.op != OP_RETURN) next[count++] = pc + 1;
        for (unsigned j = 0; j < count; ++j) {
            if (!seen[next[j]][bits]) {
                seen[next[j]][bits] = true;
                queue[tail++] = next[j] * GRAPH_STATES + bits;
            }
        }
    }
    return reachable == (1u << GRAPH_REGISTERS) - 1;
}
static Instruction ins(Opcode op, uint32_t dst, uint32_t a, uint32_t b, uint32_t c) {
    return (Instruction){op, dst, a, b, c, 1, 1};
}
static void graph_check(const Program *p, bool valid, bool serialized) {
    Context *ctx = context("fuzz-graph");
    if (!setjmp(ctx->failure)) {
        if (serialized) (void)roundtrip(ctx, p); else verify(ctx, p);
    }
    if (ctx->status != (valid ? 0 : 65)) failed("verifier differs from the independent path model");
    dispose(ctx);
}
static void graph_case(const Program *p, bool valid) {
    ++graphs; if (valid) ++valid_graphs; else ++invalid_graphs;
    fprintf(stderr, "verifier graph %zu: expected %s\n", graphs, valid ? "acceptance" : "rejection");
    inspect(p, stderr);
    graph_check(p, valid, false); graph_check(p, valid, true);
}
static void graph_cases(void) {
    for (unsigned test = 0; test < MODEL_CASES * 4; ++test) {
        Type slots[] = {TY_INT, TY_INT}, registers[] = {TY_BOOL, TY_INT, TY_INT, TY_INT, TY_INT, TY_INT};
        uint32_t lengths[] = {0, 1};
        SwitchEntry entries[6];
        IrGlobal globals[] = {{"a", TY_INT, 0, 0}, {"b", TY_INT, 42, 0}};
        Instruction code[] = {
            ins(OP_CONST, 0, 1, 0, 0), ins(OP_CONST, 1, 42, 0, 0), ins(OP_JUMP, 0, 3, 0, 0),
            ins(OP_STORE, 0, 1, 0, 0), ins(OP_CLEAR, 1, 0, 0, 0), ins(OP_CONST, 2, 0, 0, 0),
            ins(OP_JUMP, 0, 7, 0, 0), ins(OP_LOAD, 3, 0, 0, 0), ins(OP_STORE, 1, 1, 2, 1),
            ins(OP_LOAD, 4, 1, 2, 1), ins(OP_ADD, 5, 3, 4, 0), ins(OP_JUMP, 0, 12, 0, 0),
            ins(OP_RETURN, 0, 5, 0, 0)
        };
        if (random_number(2)) code[7] = ins(OP_GLOBAL_LOAD, 3, 0, 0, 0);
        if (random_number(2)) code[8] = ins(OP_GLOBAL_STORE, 1, 1 + random_number(5), 0, 0);
        if (random_number(2)) code[9] = ins(OP_GLOBAL_LOAD, 4, 1, 0, 0);
        IrFunction f = {.name = "main", .result = TY_INT, .slot_count = GRAPH_SLOTS, .register_count = GRAPH_REGISTERS,
            .code_count = GRAPH_CODE, .slots = slots, .registers = registers, .slot_lengths = lengths,
            .code = code, .switch_entries = entries};
        static const unsigned forks[] = {2, 6, 11};
        for (unsigned j = 0; j < 3; ++j) {
            unsigned pc = forks[j], kind = random_number(4), target = random_number(GRAPH_CODE);
            if (kind == 1) code[pc] = ins(OP_JUMP, 0, target, 0, 0);
            if (kind == 2) code[pc] = ins(OP_BRANCH, 0, 0, pc + 1, target);
            if (kind == 3) {
                unsigned count = random_number(3);
                code[pc] = ins(OP_SWITCH, random_number(3) ? pc + 1 : L_NONE, 1, f.switch_count, count);
                for (unsigned k = 0; k < count; ++k)
                    entries[f.switch_count++] = (SwitchEntry){(int32_t)k, random_number(GRAPH_CODE)};
            }
        }
        bool valid = graph_model(&f);
        Program p = {.function_count = 1, .functions = &f, .global_count = 2, .globals = globals}; graph_case(&p, valid);
        globals[0].length = 2; globals[1].length = 3; globals[1].initial = 0;
        code[7] = ins(OP_GLOBAL_LOAD, 3, 0, random_number(2) ? 2 : 5, 1);
        code[8] = ins(OP_GLOBAL_STORE, 1, random_number(2) ? 1 : 3, random_number(2) ? 2 : 5, 1);
        code[9] = ins(OP_GLOBAL_LOAD, 4, 1, random_number(2) ? 2 : 5, 1);
        graph_case(&p, graph_model(&f));
        globals[0].length = globals[1].length = 0; globals[1].initial = 42;
        /* Same arbitrary CFG, now with byte conversions, arrays and shared cells. */
        slots[0] = slots[1] = registers[3] = registers[4] = TY_BYTE;
        globals[0].type = globals[1].type = TY_BYTE;
        code[3] = ins(OP_TO_BYTE, 3, random_number(2) ? 1 : 5, 0, 0);
        code[7] = ins(OP_STORE, 0, 3, 0, 0);
        code[8] = random_number(2) ? ins(OP_GLOBAL_STORE, 1, 3 + random_number(2), 0, 0) : ins(OP_STORE, 1, 3, 2, 1);
        code[9] = random_number(2) ? ins(OP_GLOBAL_LOAD, 4, 1, 0, 0) : ins(OP_LOAD, 4, 1, 2, 1);
        code[10] = ins(OP_TO_INT, 5, random_number(2) ? 3 : 4, 0, 0);
        graph_case(&p, graph_model(&f));
        /* String operations and scalar string storage on the same verification-only CFG. */
        IrString strings[] = {{0, (const unsigned char *)""}, {1, (const unsigned char *)"*"}};
        p.string_count = 2; p.strings = strings;
        globals[0].type = globals[1].type = slots[0] = slots[1] = registers[2] = registers[4] = TY_STRING;
        globals[1].initial = 1; lengths[1] = 0; code[1].a = 0;
        code[3] = ins(OP_CONST, 2, 1, 0, 0); code[4] = ins(OP_STORE, 1, 2, 0, 0);
        code[5] = ins(OP_STRING_INDEX, 3, 2, random_number(2) ? 1 : 5, 0);
        code[7] = ins(OP_STORE, 0, 2, 0, 0);
        code[8] = random_number(2) ? ins(OP_GLOBAL_STORE, 1, random_number(2) ? 2 : 4, 0, 0) : ins(OP_STORE, 1, 2, 0, 0);
        code[9] = random_number(2) ? ins(OP_GLOBAL_LOAD, 4, 1, 0, 0) : ins(OP_LOAD, 4, 1, 0, 0);
        code[10] = ins(OP_STRING_LENGTH, 5, random_number(2) ? 2 : 4, 0, 0);
        graph_case(&p, graph_model(&f));
        /* Stream reads define values; writes only consume them. Cyclic graphs are never executed. */
        code[1] = ins(OP_READ_BYTE, 1, 0, 0, 0);
        code[4] = ins(OP_WRITE_ERROR, L_NONE, random_number(2) ? 2 : 4, 0, 0);
        code[8] = random_number(2) ? ins(OP_WRITE_STRING, L_NONE, random_number(2) ? 2 : 4, 0, 0) :
            ins(OP_WRITE_BYTE, L_NONE, 3, 0, 0);
        if (random_number(2)) code[10] = ins(OP_READ_BYTE, 5, 0, 0, 0);
        graph_case(&p, graph_model(&f));
    }
    if (!valid_graphs || !invalid_graphs) failed("graph model did not exercise acceptance and rejection");
}

int main(void) {
    if (!freopen("build/fuzz.log", "w", stderr)) { puts("fuzz: cannot open build/fuzz.log"); return 1; }
    setvbuf(stderr, NULL, _IONBF, 0);
    fprintf(stderr, "Deterministic fuzz seed: 0x%08x\n", FUZZ_SEED);
    fuzz_bytecode();
    random_state = FUZZ_SEED;
    model_cases();
    bounds_cases();
    switch_cases();
    switch_loop_cases();
    switch_limit_cases();
    expression_cases();
    let_cases();
    conditional_cases();
    scoped_lifecycle(
        "int main(){return let var x=40;snapshot=x++;y=(let var x=x+1;in x++);in snapshot/(y-42);}"
        "int recover(){return let var x=40;y=x++;in x+1;}");
    scoped_lifecycle(
        "int main(){int x=0;return if x++==0 then (let y=40;in y/(x-1)) else 42;}"
        "int recover(){int x=0;return if x++==0 then (let y=40;in y+x+1) else 1/0;}");
    static_cases();
    static_lifecycle_cases();
    graph_cases();
    shape_cases();
    struct_cases();
    enum_cases();
    byte_cases();
    string_cases();
    io_cases();
    global_array_cases();
    global_array_lifecycle_cases();
    io_array_lifecycle();
    constant_cases();
    constant_recovery();
    scoped_lifecycle(
        "answer:int=base+2;base:int=40;ready:bool=answer==42;"
        "int main(){return if ready then answer/(base-40) else 0;}"
        "int recover(){return let answer=base;in answer+2;}");
    alias_cases();
    alias_recovery();
    scoped_lifecycle(
        "Count=alias int;Flag=alias bool;answer:Count=42;ready:Flag=true;"
        "int main(){return if ready then answer/(answer-42) else 0;}"
        "Count recover(){return let answer:Count=42;in answer;}");
    namespace_cases();
    namespace_recovery();
    scoped_lifecycle(
        "n=namespace{Count=alias int;answer:Count=42;};"
        "int main(){return n::answer/(n::answer-42);}"
        "n::Count recover(){return let value:n::Count=n::answer;in value;}");
    replacement_enum_cases();
    enum_recovery();
    scoped_lifecycle(
        "Kind=enum{Start=42;Dirty=0;};static Kind cell=Kind::Start;"
        "int main(){cell=Kind::Dirty;return 1/0;}"
        "int recover(){return if cell==Kind::Start then 42 else 0;}");
    record_cases();
    record_recovery();
    scoped_lifecycle(
        "Pair=record{x:int;};int main(){Pair p=Pair{x=42;};return p.x/(p.x-42);}"
        "int recover(){Pair p=Pair{x=42;};Pair q=p;q.x=0;return p.x;}");
    scalar_expression_cases();
    scalar_expression_recovery();
    scoped_lifecycle(
        "K=enum{Off;On;};int main(){return let text=if true then \"\" else \"*\";in int(text[0]);}"
        "int recover(){return let text=if true then \"*\" else \"\";octet=if true then byte(42) else byte(256);"
        "kind=if text==\"*\" then K::On else K::Off;in if kind==K::On then int(octet) else 0;}");
    aggregate_expression_cases();
    aggregate_expression_recovery();
    scoped_lifecycle(
        "P=record{x:int;};static int visits=0;int main(){return (let p=if true then P{x=1/visits++;} else P{x=42;};in p).x;}"
        "int recover(){return (let var p=if visits==0 then P{x=42;} else P{x=1/0;};"
        "snapshot=p;changed=(p.x=0);in snapshot).x;}");
    nix_function_cases();
    nix_function_recovery();
    nix_binding_cases();
    nix_binding_recovery();
    nix_range_cases();
    nix_range_recovery();
    nix_while_cases();
    nix_while_recovery();
    grouped_while_cases();
    grouped_while_recovery();
    infix_while_cases();
    infix_while_recovery();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{var n=0;while (n)+1<2:do{visits++;n++;1/0;}return 42;};"
        "recover:()->int;recover=do{var n=0;while (n)+1<4:do{n++;}return if visits==0 then n+39 else 1/0;};");
    postfix_while_cases();
    postfix_while_recovery();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{int a[1];while (a)[visits++]<3:do{1/0;}return 42;};"
        "recover:()->int;recover=do{var n=0;while (n)++<3:do{}return if visits==0 then n+38 else 1/0;};");
    call_while_cases();
    call_while_recovery();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{"
        "while (accept) (42/visits++):do{}return 42;};"
        "recover:()->int;recover=do{var n=0;while (check) n:do{n++;}"
        "return if visits==0 then n+39 else 1/0;};accept:int->bool;accept=x:false;check:int->bool;check=n:n<3;");
    record_while_cases();
    record_while_recovery();
    scoped_lifecycle(
        "Box=record{ready:bool;};static int visits=0;main:()->int;main=do{"
        "while (Box){ready=42/visits++>0;}.ready:do{}return 42;};"
        "recover:()->int;recover=do{var n=0;while (Box){ready=n<3;}.ready:do{n++;}"
        "return if visits==0 then n+39 else 1/0;};");
    unit_postfix_cases();
    unit_postfix_recovery();
    scoped_lifecycle(
        "Box=record{x:int;};static int visits=0;main:()->int;main=do{return int(text ()[visits++]);};"
        "recover:()->int;recover=if visits==0 then answer ().x else 1/0;"
        "text:()->string;text=do{visits++;return \"\";};answer:()->Box;answer=Box{x=42;};");
    conditional_statement_cases();
    conditional_statement_recovery();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{if (visits++==0) then 42/(visits-1) else 0;return 42;};"
        "recover:()->int;recover=do{if (visits)==0 then visits=42 else visits=0;return visits;};");
    indexed_call_cases();
    indexed_call_recovery();
    scoped_lifecycle(
        "static int reads=0;static int seen=0;main:()->int;main=do{int a[1];consume a[reads+++1];return 42;};"
        "recover:()->int;recover=do{int a[1];a[0]=42;consume a[reads++];return if reads==1&&seen==42 then 42 else 0;};"
        "consume:int->void;consume=value:do{seen=seen+value;};");
    var_parameter_cases();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{var value=42;visits++;return take value 0;};"
        "recover:()->int;recover=do{var value:int=84;return if visits==0 then take value 2 else 1/0;};"
        "int take(int value,int divisor){return let var copy=value;in copy/divisor;}");
    manifest_prefix_cases();
    signature_scope_cases();
    signature_scope_recovery();
    scoped_lifecycle(
        "Count=alias int;static int visits=0;main:()->int;main=do{visits++;return sum 42 0;};"
        "recover:()->int;recover=if visits==0 then sum 84 2 else 1/0;sum:Count->Count->int;sum=Count:b:Count/b;");
    hash_comment_cases();
    hash_comment_recovery();
    scoped_lifecycle(
        "# trap source\nstatic int visits=0;main:()->int;main=do{# selected trap\nvisits++;1/0;return 42;};"
        "recover:()->int;recover=do{# fresh execution\nreturn if visits==0 then \"#\".length+41 else 1/0;};# EOF");
    nix_loop_block_recovery();
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=do{var n=0;while ((n<1)):do{n++;visits++;1/0;}return 42;};"
        "recover:()->int;recover=do{var n=0;while (let current=n;in current<3):do{n++;}"
        "return if visits==0 then n+39 else 1/0;};");
    scoped_lifecycle(
        "static int visits=0;main:()->int;main=divide visits++;"
        "recover:()->int;recover=if visits==0 then 42 else 1/0;divide:int->int;divide=x:42/x;");
    remove("build/fuzz-roundtrip.lbc");
    printf("fuzz: %zu bytecode inputs (%zu accepted, %zu rejected); %zu semantic programs, %zu VM executions passed\n",
           inputs, accepted, rejected, programs, executions);
    printf("fuzz: %zu verifier graphs (%zu accepted, %zu rejected) matched the independent path model\n",
           graphs, valid_graphs, invalid_graphs);
    printf("fuzz: %zu static lifecycle programs preserved initializers across traps, cleanup and retries\n", lifecycle_programs);
    printf("fuzz: %zu constant-shape programs matched independent lengths, dispatch and bounds models\n", shape_programs);
    printf("fuzz: %zu struct programs matched independent copy, field and call models\n", struct_programs);
    printf("fuzz: %zu enum programs matched independent value, dispatch and state models\n", enum_programs);
    printf("fuzz: %zu byte programs matched independent storage, conversion and state models\n", byte_programs);
    printf("fuzz: %zu string programs matched independent byte, equality, bounds and state models\n", string_programs);
    printf("fuzz: %zu I/O programs matched independent input, output, error, EOF and trap models\n", io_programs);
    printf("fuzz: %zu static array programs matched independent shared storage and evaluation-order models\n", global_array_programs);
    printf("fuzz: %zu static array lifecycle programs survived traps, cleanup and fresh retries\n", global_array_lifecycles);
    printf("fuzz: %zu static-buffer I/O lifecycle program passed 5 failure modes and %zu executions\n", io_array_programs, io_array_executions);
    printf("fuzz: %zu let programs matched lexical-cell models; source/bytecode trap cleanup and retries passed\n", let_programs);
    printf("fuzz: %zu conditional programs matched selected-branch scope models; cleanup and retries passed\n", conditional_programs);
    printf("fuzz: %zu constant programs matched full-width forward DAG models; source/bytecode cleanup and retries passed\n", constant_programs);
    printf("fuzz: %zu constant rejection/cleanup/recompile cycles passed\n", constant_rejections);
    printf("fuzz: %zu alias programs matched full-width four-scalar models; source/bytecode cleanup and retries passed\n", alias_programs);
    printf("fuzz: %zu alias rejection/cleanup/recompile cycles passed\n", alias_rejections);
    printf("fuzz: %zu namespace programs matched full-width shared-cell and relative-lookup models\n", namespace_programs);
    printf("fuzz: %zu namespace rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", namespace_rejections);
    printf("fuzz: %zu replacement enum programs matched full-width nominal value/dispatch models\n", replacement_enum_programs);
    printf("fuzz: %zu enum rejection/cleanup/recompile cycles passed; source/bytecode nominal-cell trap recovery passed\n", enum_rejections);
    printf("fuzz: %zu record programs matched full-width written-order, six-field and value-copy models\n", record_programs);
    printf("fuzz: %zu record rejection/cleanup/recompile cycles passed; source/bytecode allocation trap recovery passed\n", record_rejections);
    printf("fuzz: %zu scalar expression programs matched byte/string/nominal-enum cell, effect and selected-branch models\n", scalar_expression_programs);
    printf("fuzz: %zu scalar expression rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", scalar_expression_rejections);
    printf("fuzz: %zu aggregate expression programs matched six-field lexical-copy, effect and selected-branch models\n", aggregate_expression_programs);
    printf("fuzz: %zu aggregate expression rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", aggregate_expression_rejections);
    printf("fuzz: %zu Nix function programs matched independent eager-call, branch and bounded-loop models\n", nix_function_programs);
    printf("fuzz: %zu Nix function rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", nix_function_rejections);
    printf("fuzz: %zu name-first local binding programs matched inferred/annotated, loop and shadowing models\n", nix_binding_programs);
    printf("fuzz: %zu name-first local binding rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", nix_binding_rejections);
    printf("fuzz: %zu range loop programs matched independent half-open iteration, break/continue and nested models\n", nix_range_programs);
    printf("fuzz: %zu range loop rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", nix_range_rejections);
    printf("fuzz: %zu Nix while programs matched independent bounded-condition, break/continue and nested models\n", nix_while_programs);
    printf("fuzz: %zu Nix while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", nix_while_rejections);
    printf("fuzz: %zu grouped while programs preserved condition effects and Nix/C loop-body spellings\n", grouped_while_programs);
    printf("fuzz: %zu grouped while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", grouped_while_rejections);
    printf("fuzz: %zu Nix loop block rejection/cleanup/recompile cycles passed; valid nested blocks preserved source/bytecode results\n", nix_loop_block_rejections);
    printf("fuzz: %zu infix while programs preserved precedence, condition effects and C unary bodies\n", infix_while_programs);
    printf("fuzz: %zu infix while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", infix_while_rejections);
    printf("fuzz: %zu postfix while programs preserved field/index/update effects and bounded loop results\n", postfix_while_programs);
    printf("fuzz: %zu postfix while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", postfix_while_rejections);
    printf("fuzz: %zu grouped-call while programs preserved complete arity and eager argument/predicate effects\n", call_while_programs);
    printf("fuzz: %zu grouped-call while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", call_while_rejections);
    printf("fuzz: %zu record while programs preserved constructor order and bounded loop results\n", record_while_programs);
    printf("fuzz: %zu record while rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", record_while_rejections);
    printf("fuzz: %zu unit-call postfix programs preserved result/index effects and bounded loop results\n", unit_postfix_programs);
    printf("fuzz: %zu unit-call postfix rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", unit_postfix_rejections);
    printf("fuzz: %zu conditional statement programs preserved condition/branch effects and bounded loop results\n", conditional_statement_programs);
    printf("fuzz: %zu conditional statement rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", conditional_statement_rejections);
    printf("fuzz: %zu indexed-call programs preserved argument/index effects and declaration identity\n", indexed_call_programs);
    printf("fuzz: %zu indexed-call rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", indexed_call_rejections);
    printf("fuzz: %zu hash-comment programs preserved bounded results; %zu token/data/position checks matched padded whitespace\n", hash_comment_programs, hash_comment_token_checks);
    printf("fuzz: %zu hash-comment rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", hash_comment_rejections);
    printf("fuzz: %zu signature-scope programs preserved signature types, parameter shadowing and value copies\n", signature_scope_programs);
    printf("fuzz: %zu signature-scope rejection/cleanup/recompile cycles passed; source/bytecode trap recovery passed\n", signature_scope_rejections);
    printf("fuzz: %zu manifest-prefix models rejected source trivia and preserved decoded canonical names; cleanup/recompile passed\n", manifest_prefix_models);
    printf("fuzz: %zu var-parameter rejection/cleanup/recompile models preserved typed C parameters, Nix locals and let var; source/bytecode trap recovery passed\n", var_parameter_models);
    return 0;
}
