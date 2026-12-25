#!/bin/sh
set -eu
compiler=$(realpath "$1")
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
mkdir -p "$root/build"
work=$(mktemp -d "$root/build/test.XXXXXX")
trap 'rm -rf -- "$work"' EXIT HUP INT TERM
count=0
cat >"$work/package.json" <<EOF
{"version":1,"package":"test","module_roots":[{"package":"test","prefix":"","path":"."},{"package":"test","prefix":"examples","path":"$root/examples"}],"dependencies":[]}
EOF
source_compiler() { "$compiler" "$@" --manifest "$work/package.json"; }

status() {
    want_status=$1
    shift
    actual=0
    "$@" >"$work/stdout" 2>"$work/stderr" || actual=$?
    if [ "$actual" -ne "$want_status" ]; then
        cat "$work/stderr" >&2
        echo "FAIL: expected exit $want_status, got $actual: $*" >&2
        exit 1
    fi
    count=$((count + 1))
}

program() {
    program_status=$1
    source=$2
    program_error=${3:-'VM trap:'}
    printf 'module input;\n%s\n' "$source" >"$work/input.l"
    status 0 source_compiler check "$work/input.l"
    status "$program_status" source_compiler run "$work/input.l"
    if [ "$program_status" -eq 70 ]; then grep -Fq "$program_error" "$work/stderr"; fi
    status 0 source_compiler compile "$work/input.l" -o "$work/first.lbc"
    status 0 "$compiler" check "$work/first.lbc"
    status "$program_status" "$compiler" run "$work/first.lbc"
    if [ "$program_status" -eq 70 ]; then grep -Fq "$program_error" "$work/stderr"; fi
    status 0 source_compiler inspect "$work/input.l"
    cp "$work/stdout" "$work/source.ir"
    status 0 "$compiler" inspect "$work/first.lbc"
    cmp "$work/source.ir" "$work/stdout"
    status 0 source_compiler compile "$work/input.l" -o "$work/second.lbc"
    cmp "$work/first.lbc" "$work/second.lbc"
}

program 42 'int main(){return 6*7;}'
program 55 'int fib(int n){if(n<2)return n;return fib(n-1)+fib(n-2);} int main(){return fib(10);}'
program 42 'int main(){int n=0;for(int i=0;i<7;i++){n=n+i;}while(n<42)n++;return n;}'
program 42 'int sum(int a,int b){return a+b;}int main(){return sum(sum(10,10),sum(10,12));}'
program 7 'int main(){int n=7;{int n=100;n++;}return n;}'
program 0 'int main(){int n=0;bool b=false&&((n=1)==1);bool c=true||((n=2)==2);return n;}'
program 2 'int main(){int n=0;bool b=true&&((n=1)==1);bool c=false||((n=2)==2);return n;}'
program 42 'void nop(){}void done(){return;} int main(){nop();done();auto n=40;n++;n++;return n;}'
program 42 'int main(){int x=0;int y=0;x=y=42;return +x;}'
program 1 'int main(){if(!false&&true!=false&&1==1&&1<=2&&2>=1&&2>1)return 1;else return 2;}'
program 42 'int main(){int n=43;int old=n--;if(old!=43)return 1;return n;}'
program 42 'int main(){for(;;){return 42;}return 0;}'
program 42 'int main(){int n=0;for(n=40;n<42;){n++;}return n;}'
program 42 'int main(){if(false){return 0;}else{int x=1;}return 42;}'
program 42 'int main(){if(true){int x=1;}else{return 0;}return 42;}'
program 42 'int main(){if(false){return 0;}return 42;}'
program 0 'int main(){return -2147483648%3+2;}'
program 0 'int main(){return 2147483647-2147483647;}'
program 0 'int main(){;return 7/2-3;}'
program 70 'int main(){return 2147483647+1;}'
program 70 'int main(){return -2147483648-1;}'
program 70 'int main(){return 100000*100000;}'
program 70 'int main(){return -(-2147483648);}'
program 70 'int main(){return 1/0;}'
program 70 'int main(){return 1%0;}'
program 70 'int main(){return -2147483648/-1;}'
program 70 'int main(){return -2147483648%-1;}'
program 70 'int recurse(){return recurse();}int main(){return recurse();}'
program 70 'int main(){while(true){}return 0;}'
program 70 'pub extern int host_add(int a, int b); int main(){return host_add(20, 22);}' 'unbound host function'
program 70 'pub extern void host_note(int value); pub struct Point { int x; int y; }; pub extern Point host_move(Point p, int dx); int main(){ Point p = host_move(Point{1,2}, 3); host_note(p.x); return p.x; }' 'unbound host function'

program 42 'int main(){int a[3];a[0]=40;a[2]=2;return a[0]+a[1]+a[2];}'
program 0 'int main(){int a[65535];int b[1];return a[65534]+b[0];}'
program 42 'int main(){bool b[2];b[1]=true;if(!b[0]&&b[1])return 42;return 0;}'
program 42 'int main(){int a[5];for(int i=0;i<5;i++)a[i]=i*i;int sum=0;for(int i=0;i<5;i++)sum=sum+a[i];return sum+12;}'
program 42 'int main(){int a[2];int i=0;a[i++]=40;int old=a[0]++;a[0]--;return old+i+1;}'
program 42 'int main(){int a[2];int i=0;a[i++]=i;int old=a[i++]++;return a[0]+old+i+39;}'
program 42 'int main(){int a[2];a[0]=a[1]=21;return a[0]+a[1];}'
program 42 'int main(){int a[2];int b[1];b[0]=1;a[b[0]]=42;return a[b[0]];}'
program 0 'int main(){for(int i=0;i<2;i++){int a[1];if(a[0]!=0)return 1;a[0]=42;}return 0;}'
program 42 'int f(int n){int a[1];a[0]=n;if(n>0)return a[0]+f(n-1);return 0;}int main(){return f(6)*2;}'
program 0 'int main(){const int a[1];{int a[1];a[0]=42;}return a[0];}'
program 70 'int main(){int a[3];return a[3];}' 'array index out of bounds'
program 70 'int main(){int a[3];return a[-1];}' 'array index out of bounds'
program 70 'int main(){int a[3];a[3]=1;return 0;}' 'array index out of bounds'
program 70 'int main(){int a[3];a[-1]=1;return 0;}' 'array index out of bounds'
program 70 'int main(){int a[3];a[3]++;return 0;}' 'array index out of bounds'
program 70 'int main(){int a[1];a[1]=1/0;return 0;}' 'array index out of bounds'
program 70 'int main(){int a[1];a[0]=2147483647;a[0]++;return 0;}' 'integer overflow'
program 70 'int main(){int a[1];a[0]=-2147483648;a[0]--;return 0;}' 'integer overflow'

program 42 'int main(){int n=0;int sum=0;while(true){n++;if(n==7)break;sum=sum+n;}return sum*2;}'
program 42 'int main(){int n=0;int sum=0;while(n<8){n++;if(n%2==1)continue;sum=sum+n;}return sum+22;}'
program 42 'int main(){int sum=0;for(int i=0;i<10;i++){if(i<2)continue;if(i>4)continue;sum=sum+i;}return sum+33;}'
program 42 'int main(){int sum=0;for(int i=0;i<10;i++){if(i==3)break;if(i>5)break;sum=sum+i;}return sum+39;}'
program 42 'int main(){int sum=0;for(int i=0;i<10;i++){if(i==7)break;if(i==3)break;sum=sum+i;}return sum+39;}'
program 42 'int main(){int n=0;for(int i=0;i<5;i++){if(i==3)break;for(int j=0;j<5;j++){if(j==1)continue;if(j==4)break;n++;}}return n+33;}'
program 42 'int main(){for(int i=0;i<3;i++){while(true)break;continue;1/0;}return 42;}'
program 42 'int main(){int n=0;int sum=0;while(n<3){n++;int i=0;while(true){i++;if(i==2)continue;if(i==4)break;sum++;}if(n<3)continue;break;}return sum+36;}'
program 42 'int main(){for(;;1/0){break;}return 42;}'
program 42 'int main(){for(;;1/0){return 42;}return 0;}'
program 42 'int main(){int n=0;for(;n<3;){n++;continue;}return n+39;}'
program 42 'int main(){int n=0;for(;;n++){if(n<3)continue;else break;}return n+39;}'
program 42 'int main(){for(int i=0;i<3;i++)continue;return 42;}'
program 42 'int main(){int n=0;while((n=n+1)<3)continue;return n+39;}'
program 42 'int main(){int sum=0;for(int i=0;i<3;i++){int a[1];if(a[0]!=0)return 1;a[0]=i;if(i<2)continue;sum=sum+a[0];}return sum+40;}'
program 42 'void f(){for(;;){break;}}int main(){f();return 42;}'
program 70 'int main(){while(true)continue;return 0;}' 'instruction limit exceeded'
program 70 'int main(){for(;;1/0)continue;return 0;}' 'division by zero'

program 42 'int pick(int n){switch(n){case 0:return 10;case 1:return 20;case 2:case 3:return 30;default:return 99;}}int main(){return pick(0)+pick(1)+pick(2)+pick(3)+pick(4)-147;}'
program 42 'int main(){int n=0;switch(5){case 1:n=1;break;default:n=2;}return n+40;}'
program 42 'int main(){int n=0;switch(2){case 1:n=1;case 2:n=2;case 3:n=n+1;}return n+39;}'
program 42 'int main(){switch(9){}return 42;}'
program 42 'int main(){int n=1;switch(n){case 1:n=41;}return n+1;}'
program 42 'int main(){int n=0;switch(-1){case -1:n=20;break;default:n=1;}return n+22;}'
program 42 'int main(){int n=0;switch(2147483647){case 2147483647:n=40;break;}return n+2;}'
program 42 'int main(){int n=0;switch(-2147483648){case -2147483648:n=40;break;}return n+2;}'
program 42 'int f(int n){switch(n){case 1:return 1;default:return 0;}}int main(){return f(1)*42;}'
program 42 'int f(int n){switch(n){case 1:return 1;default:return 0;}}int main(){return f(9)+42;}'
program 42 'int f(int n){switch(n){case 1:break;default:return 1;}return 0;}int main(){return f(1)+42;}'
program 42 'int f(int n){switch(n){case 1:break;default:return 1;}return 0;}int main(){return f(9)+41;}'
program 42 'int main(){int n=0;while(true){switch(n){case 3:break;default:n++;continue;}break;}return n+39;}'
program 42 'int main(){int total=0;for(int i=0;i<4;i++){switch(i){case 0:total=total+1;continue;case 1:total=total+10;break;default:total=total+100;break;}}return total-169;}'
program 42 'int main(){switch(2){case 1:{int x=1;return x;}case 2:{int x=42;return x;}default:return 0;}}'
program 42 'int main(){int a[3];a[0]=2;switch(a[0]){case 2:a[1]=42;break;default:return 0;}return a[1];}'
program 42 'int main(){switch(1+1){case 2:return 42;default:return 0;}}'
program 42 'int main(){int n=0;for(;;){switch(n){case 2:return 42;}n++;}return 0;}'
program 70 'int main(){while(true){switch(1){case 1:continue;case 2:return 0;}return 0;}return 0;}' 'instruction limit exceeded'
program 70 'int main(){int n=0;switch(n){case 0:1/0;default:break;}return 42;}' 'division by zero'
program 42 'int main(){switch(1){default:return 42;break;int n=1;}}'
program 42 'int main(){switch(1){default:return 42;{break;int n=1;}}}'
program 42 'int main(){switch(1){case 1:return 42;1/0;default:return 0;}}'
program 42 'int main(){int n=0;switch(1){case 1:n=42;break;n=0;default:return 0;}return n;}'
program 42 'int main(){switch(3){default:case 0:case 1:return 42;}}'
program 42 'int main(){int n=0;switch(2){default:n=1;case 2:n=n+41;}return n+1;}'
program 42 'int main(){switch(1){default:while(true){break;}return 42;}}'
program 42 'int main(){switch(1){default:for(;;){break;}return 42;}}'
program 42 'int main(){int n=0;for(int i=0;i<3;i++){switch(i){default:switch(i){default:continue;}}n=1;}return n+42;}'
program 42 'int main(){int n=0;switch(0){default:switch(1){case 1:break;default:return 0;}n=42;break;}return n;}'
program 42 'int main(){switch(0){default:if(true)return 42;else return 0;}}'
program 42 'int main(){switch(0){default:if(false)break;else return 42;}return 0;}'
program 42 'int main(){int a[1];a[0]=2;int index=0;int n=0;switch(a[index++]){case 2:n=41;break;default:return 0;}return n+index;}'
program 42 'int main(){switch(2){case 1:int n=7;case 2:n=42;return n;default:return 0;}}'

status 42 source_compiler run "$root/examples/answer.l"
status 55 source_compiler run "$root/examples/fibonacci.l"
status 42 source_compiler run "$root/examples/arrays.l"
status 42 source_compiler run "$root/examples/loop_control.l"
status 42 source_compiler run "$root/examples/switch_demo.l"
status 42 source_compiler run "$root/examples/modules.l"
status 42 source_compiler run "$root/examples/constants.l"
status 42 source_compiler run "$root/examples/static_demo.l"
status 42 source_compiler run "$root/examples/alias_demo.l"
status 42 source_compiler run "$root/examples/constant_shapes.l"
status 42 source_compiler run "$root/examples/struct_demo.l"
status 42 source_compiler run "$root/examples/enum_demo.l"
status 42 source_compiler run "$root/examples/tasks.l"
status 42 source_compiler run "$root/examples/byte_demo.l"
status 42 source_compiler run "$root/examples/string_demo.l"

stdlib_tests="$root/tests/stdlib"
for module in math ascii strings fmt; do
    expected="$work/expected"
    : >"$expected"
    if [ "$module" = fmt ]; then
        printf '0|1200-42\n-2147483648\n2147483647\n7\n00|09|0a|0f|10|ab|ff\n00\n0a\nff\n00000000\n0000000a\n000000ff\n12345678\n7fffffff\nffffffff\nfffffff0\nffffff01\nffff0000\nfffeffff\n80000001\n80000000\n80000000|7fffffff\n0|0|  0|0|   7|-7|-7| -7|   -7\n10| 10|-10| -10|    1200|1200|1200|-1\n2147483647|  2147483647|2147483647\n-2147483648|   -2147483648|-2147483648\n' >"$expected"
    fi
    status 0 "$compiler" run "$stdlib_tests/$module.l" --manifest "$stdlib_tests/package.json"
    cmp "$expected" "$work/stdout"
    test ! -s "$work/stderr"
    status 0 "$compiler" compile "$stdlib_tests/$module.l" --manifest "$stdlib_tests/package.json" -o "$work/stdlib.lbc"
    status 0 "$compiler" run "$work/stdlib.lbc"
    cmp "$expected" "$work/stdout"
    test ! -s "$work/stderr"
done

printf 'gap = 4\nname = lwm\nbad line\n' >"$work/lconfig.in"
status 0 sh -c 'printf "gap = 4\nname = lwm\n" | "$1" run "$2/examples/lconfig.l" --manifest "$2/examples/package.json" > "$3"' sh "$compiler" "$root" "$work/lconfig.out"
printf 'gap=4\nname=lwm\n' >"$work/lconfig.expected"
cmp "$work/lconfig.expected" "$work/lconfig.out"
status 1 sh -c 'printf "bad line\n" | "$1" run "$2/examples/lconfig.l" --manifest "$2/examples/package.json"' sh "$compiler" "$root"

status 64 "$compiler"
status 64 "$compiler" unknown ignored
status 64 "$compiler" compile ignored
status 64 "$compiler" compile ignored --output ignored
status 64 "$compiler" compile ignored -o ignored
status 64 "$compiler" check ignored extra
status 74 "$compiler" check "$work/missing.l"
printf 'module bad;\nint main(){return true;}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -q ':2:12: error: expected int, got bool' "$work/stderr"
status 65 source_compiler compile "$work/bad.l" -o "$work/invalid.lbc"
test ! -e "$work/invalid.lbc"
printf 'module bad;\nint main(){break;return 0;}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq ':2:12: error: break requires an enclosing loop' "$work/stderr"
printf 'module bad;\nint main(){continue;return 0;}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq ':2:12: error: continue requires an enclosing loop' "$work/stderr"
printf 'module bad;\nint main(){switch(2){case 1:int n=42;case 2:return n;default:return 0;}}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq 'slot is uninitialized' "$work/stderr"
printf 'module bad;\nint main(){switch(2){case 1:int a[1];case 2:return a[0];default:return 0;}}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq 'slot is uninitialized' "$work/stderr"
printf 'module bad;\nint main(){switch(2){case 1:int n=42;case 2:n++;return n;default:return 0;}}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq 'slot is uninitialized' "$work/stderr"
printf 'module bad;\nint main(){switch(2){case 1:int a[1];case 2:a[0]=42;return a[0];default:return 0;}}\n' >"$work/bad.l"
status 65 source_compiler check "$work/bad.l"
grep -Fq 'slot is uninitialized' "$work/stderr"
status 65 "$compiler" compile "$work/first.lbc" -o "$work/no.lbc"
status 74 source_compiler compile "$root/examples/answer.l" -o "$work/missing/out.lbc"
status 74 source_compiler compile "$root/examples/answer.l" -o /dev/full
printf 'nope' >"$work/bad.lbc"
status 65 "$compiler" run "$work/bad.lbc"

# Exercise format sniffing independently of file suffix and file length.
cp "$work/first.lbc" "$work/bytecode.data"
status 0 "$compiler" check "$work/bytecode.data"
printf '' >"$work/empty.l"
status 65 "$compiler" check "$work/empty.l"
status 74 "$compiler" check x
# A successful load through a name shorter than four characters.
status 0 source_compiler compile "$root/examples/answer.l" -o "$work/answer.lbc"
cp "$work/answer.lbc" "$work/b"
status 42 sh -c 'cd "$1"; exec "$2" run b' sh "$work" "$compiler"
printf 'LBC\000\002\000\000\000' >"$work/bad.lbc"
status 65 "$compiler" run "$work/bad.lbc"
printf 'LBC\000' >"$work/bad.lbc"
status 65 "$compiler" run "$work/bad.lbc"

# Mode registry: extension/--mode resolution, verb gate, and precedence.
for ext in lnix lsh ltest lbuild lui; do
    case $ext in
        lnix) mode_name=nix ;;
        lsh) mode_name=shell ;;
        ltest) mode_name=test ;;
        lbuild) mode_name=build ;;
        lui) mode_name=ui ;;
    esac
    printf 'module x;\n' >"$work/mode.$ext"
    for verb in check run inspect; do
        status 65 "$compiler" "$verb" "$work/mode.$ext" --manifest "$work/package.json"
        grep -Fq "(mode '$mode_name')" "$work/stderr"
    done
    rm -f "$work/mode-out.lbc"
    status 65 "$compiler" compile "$work/mode.$ext" --manifest "$work/package.json" -o "$work/mode-out.lbc"
    grep -Fq "(mode '$mode_name')" "$work/stderr"
    test ! -e "$work/mode-out.lbc"
done
printf 'module mode;\nint main(){return 42;}\n' >"$work/mode.lnix"
status 65 "$compiler" check "$work/mode.lnix"
grep -Fq "(mode 'nix')" "$work/stderr"
if grep -Fq 'explicit --manifest' "$work/stderr"; then
    echo 'FAIL: mode gate must precede the manifest requirement' >&2
    exit 1
fi
printf 'module f;\nint main(){return 42;}\n' >"$work/f.lnix"
status 0 source_compiler check "$work/f.lnix" --mode l
printf 'module normal;\nint main(){return 42;}\n' >"$work/normal.l"
status 65 "$compiler" check "$work/normal.l" --mode nix --manifest "$work/package.json"
grep -Fq "(mode 'nix')" "$work/stderr"
status 65 "$compiler" check "$work/normal.l" --mode ui --manifest "$work/package.json"
grep -Fq "(mode 'ui')" "$work/stderr"
status 64 "$compiler" check "$work/nope.l" --mode bogus --manifest "$work/package.json"
status 64 "$compiler" check "$work/normal.l" --mode l --mode nix --manifest "$work/package.json"
status 64 "$compiler" check "$work/normal.l" --manifest "$work/package.json" --mode
status 65 "$compiler" check "$work/normal.l" --mode bytecode --manifest "$work/package.json"
cp "$work/first.lbc" "$work/magic.lnix"
status 0 "$compiler" check "$work/magic.lnix"
printf 'module input;\nint main(){return 42;}\n' >"$work/a"
status 0 source_compiler check "$work/a"
cp "$work/a" "$work/a.lnixx"
status 0 source_compiler check "$work/a.lnixx"
status 74 "$compiler" check "$work/nope.lnix" --manifest "$work/package.json"
printf 'module input;\nint main(){return 42;}\n' >"$root/build/outside-mode.lnix"
status 65 source_compiler check "$root/build/outside-mode.lnix" --mode l
grep -Fq 'invalid module declaration' "$work/stderr"
rm -f "$root/build/outside-mode.lnix"
mkdir "${work}-mode"
printf 'module input;\nint main(){return 42;}\n' >"${work}-mode/x.lnix"
status 65 source_compiler check "${work}-mode/x.lnix" --mode l
grep -Fq 'invalid module declaration' "$work/stderr"
rm -rf "${work}-mode"
status 0 sh -c 'cd "$1" && "$2" check a --manifest "$1/package.json"' sh "$work" "$compiler"

# CLI std.fs bindings (`l run` only): distinct return codes 1..14 per failing
# phase, 42 iff all pass. `module fs;` (not input) so this .l entry sits at
# its mapped source-root path $work/fs.l.
cat >"$work/fs-package.json" <<EOF
{"version":1,"package":"test","module_roots":[{"package":"test","prefix":"","path":"."},{"package":"stdlib","prefix":"std","path":"$root/stdlib"}],"dependencies":[{"from":"test","to":"stdlib"}]}
EOF
{
    printf 'module fs;\nimport std.fs as fs;\nint main(){\n'
    printf '%s\n' \
        'if(fs::fs_open("nope/x.txt")!=-1)return 1;' \
        'if(fs::fs_exists("nope")!=0)return 2;' \
        'int h=fs::fs_open("build/cli-fs-test.txt");' \
        'if(h<1)return 3;' \
        'if(fs::fs_write_string(h,"hello")!=0)return 4;' \
        'if(fs::fs_write_string(h,"")!=0)return 5;' \
        'if(fs::fs_close(h)!=0||fs::fs_close(h)!=-2)return 6;' \
        'if(fs::fs_exists("build/cli-fs-test.txt")!=1)return 7;' \
        'h=fs::fs_open("build/cli-fs-test.txt");' \
        'if(h<1||fs::fs_read_byte(h)!=104||fs::fs_read_byte(h)!=101||fs::fs_read_byte(h)!=108||fs::fs_read_byte(h)!=108||fs::fs_read_byte(h)!=111||fs::fs_read_byte(h)!=-1||fs::fs_read_byte(999)!=-2||fs::fs_read_byte(0)!=-2)return 8;' \
        'if(fs::fs_write_string(999,"x")!=-2||fs::fs_close(h)!=0)return 9;' \
        'if(fs::fs_open("a\0b")!=-1)return 10;' \
        'if(fs::fs_open("")!=-1||fs::fs_exists("")!=0)return 11;' \
        'if(fs::fs_exists("a\0b")!=0)return 15;'
    printf 'if(fs::fs_open("'
    head -c 2000 /dev/zero | tr '\0' 'x'
    printf '")!=-1)return 12;\n'
    printf '%s\n' 'int f=fs::fs_open("/dev/full");'
    printf '%s' 'if(f<1||fs::fs_write_string(f,"x")!=-1||fs::fs_write_string(f,"'
    head -c 65535 /dev/zero | tr '\0' 'x'
    printf '")!=-1||fs::fs_close(f)!=0)return 13;\n'
    printf '%s\n' \
        'int hs[16];' \
        'for(int i=0;i<16;i++){hs[i]=fs::fs_open("build/cli-fs-test.txt");if(hs[i]<1)return 14;}' \
        'if(fs::fs_open("build/cli-fs-test.txt")!=-1)return 14;' \
        'for(int i=0;i<16;i++){if(fs::fs_close(hs[i])!=0)return 14;}' \
        'return 42;'
    printf '}\n'
} >"$work/fs.l"
rm -f "$root/build/cli-fs-test.txt"
status 42 "$compiler" run "$work/fs.l" --manifest "$work/fs-package.json"
printf 'hello' >"$work/fs.expected"
cmp "$work/fs.expected" "$root/build/cli-fs-test.txt"
rm -f "$root/build/cli-fs-test.txt"

# CLI std.env / std.hash / std.fs (mkdir/is_dir/list) bindings (`l run`
# only; reuse fs-package.json, whose std root maps std.*). Distinct return
# codes per failing check, 42 iff all pass (except hash-length stdout cases).
cat >"$work/env.l" <<'EOF'
module env;
import std.env as env;
int main(){
    if(env::env_argc()!=3)return 1;
    if(env::env_arg(1)!="one")return 2;
    if(env::env_arg(2)!="two")return 3;
    if(env::env_arg(3)!="")return 4;
    if(env::env_arg(-1)!="")return 5;
    if(!(env::env_arg(0).length>0))return 6;
    return 42;
}
EOF
status 42 "$compiler" run "$work/env.l" --manifest "$work/fs-package.json" -- one two

for len in 0 55 56 63 64 65 119 120 1000; do
    {
        printf 'module hashlen;\nimport std.hash as hash;\nimport std.io as io;\nint main(){\n'
        printf 'int h=hash::hash_new();\nif(h<1)return 1;\nif(hash::hash_update(h,"'
        head -c "$len" /dev/zero | tr '\0' 'x'
        printf '")!=0)return 2;\n'
        printf 'string d=hash::hash_final(h);\n'
        printf 'if(d.length!=64)return 3;\n'
        printf 'io::write_string(d);\nreturn 42;\n}\n'
    } >"$work/hashlen.l"
    expected=$(head -c "$len" /dev/zero | tr '\0' 'x' | sha256sum | cut -d' ' -f1)
    printf '%s' "$expected" >"$work/hash.expected"
    status 42 "$compiler" run "$work/hashlen.l" --manifest "$work/fs-package.json"
    cmp "$work/hash.expected" "$work/stdout"
done

cat >"$work/hashtest.l" <<'EOF'
module hashtest;
import std.hash as hash;
int main(){
    int h=hash::hash_new();
    if(h<1)return 1;
    if(hash::hash_update(h,"a")!=0)return 2;
    if(hash::hash_update(h,"bc")!=0)return 3;
    string d=hash::hash_final(h);
    if(d!="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")return 4;
    if(hash::hash_update(999,"x")!=-1)return 5;
    if(hash::hash_final(999)!="")return 6;
    if(hash::hash_update(3,"x")!=-1)return 9;
    if(hash::hash_update(0,"x")!=-1||hash::hash_update(-1,"x")!=-1)return 10;
    int hs[16];
    for(int i=0;i<16;i++){hs[i]=hash::hash_new();if(hs[i]<1)return 7;}
    if(hash::hash_new()!=-1)return 8;
    string dummy="";
    for(int i=0;i<16;i++){dummy=hash::hash_final(hs[i]);}
    return 42;
}
EOF
status 42 "$compiler" run "$work/hashtest.l" --manifest "$work/fs-package.json"

rm -rf "$root/build/cli-list-dir"
cat >"$work/fslist.l" <<'EOF'
module fslist;
import std.fs as fs;
int main(){
    if(fs::fs_mkdir("build/cli-list-dir")!=0)return 1;
    if(fs::fs_mkdir("build/cli-list-dir")!=-1)return 2;
    if(fs::fs_is_dir("build/cli-list-dir")!=1)return 3;
    int hb=fs::fs_open("build/cli-list-dir/b.txt");
    if(hb<1)return 4;
    if(fs::fs_write_string(hb,"b")!=0||fs::fs_close(hb)!=0)return 5;
    int ha=fs::fs_open("build/cli-list-dir/a.txt");
    if(ha<1)return 6;
    if(fs::fs_write_string(ha,"a")!=0||fs::fs_close(ha)!=0)return 7;
    if(fs::fs_is_dir("build/cli-list-dir/a.txt")!=0)return 8;
    if(fs::fs_is_dir("build/cli-list-missing")!=0)return 9;
    if(fs::fs_list("build/cli-list-dir",0)!="a.txt")return 10;
    if(fs::fs_list("build/cli-list-dir",1)!="b.txt")return 11;
    if(fs::fs_list("build/cli-list-dir",2)!="")return 12;
    if(fs::fs_list("build/cli-list-dir",-1)!="")return 13;
    if(fs::fs_list("build/cli-list-missing",0)!="")return 14;
    if(fs::fs_list("build/cli-list-dir/a.txt",0)!="")return 15;
    if(fs::fs_mkdir("build/cli-list-dir/a.txt")!=-1)return 16;
    if(fs::fs_mkdir("a\0b")!=-1)return 17;
    if(fs::fs_is_dir("a\0b")!=0)return 18;
    if(fs::fs_list("a\0b",0)!="")return 19;
    return 42;
}
EOF
status 42 "$compiler" run "$work/fslist.l" --manifest "$work/fs-package.json"
rm -rf "$root/build/cli-list-dir"

rm -rf "$root/build/cli-list-many"
mkdir -p "$root/build/cli-list-many"
i=0
while [ "$i" -lt 260 ]; do
    : >"$root/build/cli-list-many/f$(printf '%03d' "$i")"
    i=$((i+1))
done
cat >"$work/fslistmany.l" <<'EOF'
module fslistmany;
import std.fs as fs;
int main(){
    if(fs::fs_list("build/cli-list-many",255)=="")return 1;
    if(fs::fs_list("build/cli-list-many",256)!="")return 2;
    return 42;
}
EOF
status 42 "$compiler" run "$work/fslistmany.l" --manifest "$work/fs-package.json"
rm -rf "$root/build/cli-list-many"

rm -f "$root/build/cli-fs-test.txt" "$root/build/cli-fs-test2.txt"
cat >"$work/fsnew.l" <<'EOF'
module fsnew;
import std.fs as fs;
int main(){
    int h=fs::fs_open_write("build/cli-fs-test.txt");
    if(h<1)return 1;
    if(fs::fs_write_string(h,"hello world")!=0)return 2;
    if(fs::fs_close(h)!=0)return 3;
    h=fs::fs_open_write("build/cli-fs-test.txt");
    if(h<1)return 4;
    if(fs::fs_write_string(h,"hi")!=0)return 5;
    if(fs::fs_close(h)!=0)return 6;
    h=fs::fs_open("build/cli-fs-test.txt");
    if(h<1)return 7;
    if(fs::fs_read_byte(h)!=104)return 8;
    if(fs::fs_read_byte(h)!=105)return 9;
    if(fs::fs_read_byte(h)!=-1)return 10;
    if(fs::fs_close(h)!=0)return 11;
    if(fs::fs_open_write("nope/x.txt")!=-1)return 12;
    string rp=fs::fs_realpath("build/cli-fs-test.txt");
    if(!(rp.length>0))return 13;
    if(fs::fs_is_dir(rp)!=0)return 14;
    if(fs::fs_realpath("build/cli-fs-test.txt.missing")!="")return 15;
    if(fs::fs_realpath("a\0b")!="")return 16;
    if(fs::fs_rename("build/cli-fs-test.txt","build/cli-fs-test2.txt")!=0)return 17;
    if(fs::fs_exists("build/cli-fs-test2.txt")!=1)return 18;
    if(fs::fs_exists("build/cli-fs-test.txt")!=0)return 19;
    if(fs::fs_rename("build/cli-fs-test.txt.missing","build/cli-fs-test3.txt")!=-1)return 20;
    int hs[16];
    for(int i=0;i<16;i++){hs[i]=fs::fs_open_write("build/cli-fs-test.txt");if(hs[i]<1)return 21;}
    if(fs::fs_open_write("build/cli-fs-test.txt")!=-1)return 22;
    for(int i=0;i<16;i++){if(fs::fs_close(hs[i])!=0)return 23;}
    if(fs::fs_open_write("a\0b")!=-1)return 24;
    if(fs::fs_rename("a\0b","build/cli-fs-test2.txt")!=-1||fs::fs_rename("build/cli-fs-test2.txt","a\0b")!=-1)return 25;
    return 42;
}
EOF
status 42 "$compiler" run "$work/fsnew.l" --manifest "$work/fs-package.json"
printf 'hi' >"$work/fsnew.expected"
cmp "$work/fsnew.expected" "$root/build/cli-fs-test2.txt"
rm -f "$root/build/cli-fs-test.txt" "$root/build/cli-fs-test2.txt"

{
    printf 'module fsjoin;
import std.fs as fs;
int main(){
'
    printf '%s\n' \
        'if(fs::fs_join("a","b")!="a/b")return 1;' \
        'if(fs::fs_join("a/","b")!="a/b")return 2;' \
        'if(fs::fs_join("","b")!="b")return 3;' \
        'if(fs::fs_join("a","")!="a/")return 4;' \
        'if(fs::fs_join("","")!="")return 5;'
    printf 'if(fs::fs_join("'
    head -c 2000 /dev/zero | tr '\0' 'x'
    printf '","'
    head -c 100 /dev/zero | tr '\0' 'y'
    printf '")!="")return 6;
'
    printf 'if(fs::fs_join("'
    head -c 2000 /dev/zero | tr '\0' 'x'
    printf '/","'
    head -c 100 /dev/zero | tr '\0' 'y'
    printf '")!="")return 7;
'
    printf 'return 42;
}
'
} >"$work/fsjoin.l"
status 42 "$compiler" run "$work/fsjoin.l" --manifest "$work/fs-package.json"

# CLI std.git git_fetch/git_verify path-length caps (`l run` only):
# 50 + result, where git_fetch returns -1 and git_verify returns 0 on
# any cli_path failure, before any git spawn.
cat >"$work/gitdest.l" <<'EOF'
module gitdest;
import std.git as git;
import std.env as env;
int main(){return 50 + git::git_fetch(env::env_arg(1), env::env_arg(2), env::env_arg(3));}
EOF
long_dest=$(head -c 2000 /dev/zero | tr '\0' 'x')
rev40=$(head -c 40 /dev/zero | tr '\0' 'a')
status 49 "$compiler" run "$work/gitdest.l" --manifest "$work/fs-package.json" -- "https://example.com/x.git" "$rev40" "$long_dest"
long_rev=$(head -c 100 /dev/zero | tr '\0' 'a')
status 49 "$compiler" run "$work/gitdest.l" --manifest "$work/fs-package.json" -- "https://example.com/x.git" "$long_rev" "$work/gitdest-dest"
cat >"$work/gitverify.l" <<'EOF'
module gitverify;
import std.git as git;
import std.env as env;
int main(){return 50 + git::git_verify(env::env_arg(1), env::env_arg(2));}
EOF
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "$long_dest" "$rev40"
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "$work/gitverify-bare" "$long_rev"
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "build" "xyz"
long_url=$(head -c 2000 /dev/zero | tr '\0' 'x')
status 49 "$compiler" run "$work/gitdest.l" --manifest "$work/fs-package.json" -- "$long_url" "$rev40" "build/x"
rev40_g=$(head -c 40 /dev/zero | tr '\0' 'g')
status 49 "$compiler" run "$work/gitdest.l" --manifest "$work/fs-package.json" -- "https://example.com/x.git" "$rev40_g" "build/x"
rev40_dash=$(head -c 40 /dev/zero | tr '\0' '-')
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "build" "$rev40_dash"
rev40_A=$(head -c 40 /dev/zero | tr '\0' 'A')
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "build" "$rev40_A"
status 50 "$compiler" run "$work/gitverify.l" --manifest "$work/fs-package.json" -- "build" "$rev40_g"
cat >"$work/gitmat.l" <<'EOF'
module gitmat;
import std.git as git;
import std.env as env;
int main(){return 50 + git::git_materialize(env::env_arg(1), env::env_arg(2), env::env_arg(3));}
EOF
status 49 "$compiler" run "$work/gitmat.l" --manifest "$work/fs-package.json" -- "$long_dest" "$rev40" "$work/gitmat-dest"
status 49 "$compiler" run "$work/gitmat.l" --manifest "$work/fs-package.json" -- "$work/gitmat-bare" "$long_rev" "$work/gitmat-dest"
status 49 "$compiler" run "$work/gitmat.l" --manifest "$work/fs-package.json" -- "$work/gitmat-bare" "$rev40" "$long_dest"
status 49 "$compiler" run "$work/gitmat.l" --manifest "$work/fs-package.json" -- "$work/gitmat-bare" "xyz" "$work/gitmat-dest"
mkdir -p "$work/fakebin"
cp "$compiler" "$work/fakebin/l"
printf '#!/bin/sh\nkill -SEGV $$\n' >"$work/fakebin/lpkg"
chmod +x "$work/fakebin/lpkg"
status 139 sh -c 'cd "$1" && exec "$2" pkg add ../lib' sh "$root" "$work/fakebin/l"

cat >"$work/httpnul.l" <<'EOF'
module httpnul;
import std.http as http;
int main(){ if(http::http_get_file("http://127.0.0.1/\0x","build/httpnul-out.txt")!=-2)return 1; return 42; }
EOF
status 42 "$compiler" run "$work/httpnul.l" --manifest "$work/fs-package.json"

# Native `l pkg` routing in place (execs sibling lpkg-native.lbc beside $compiler).
mkdir -p "$work/routeproj/src"
cat >"$work/routeproj/lpkg.l" <<'EOF'
{
  version = 1;
  name = "hello";
  prefix = "hello";
  source = "src";
  dependencies = [];
}
EOF
printf 'module hello.main;\npub let main = fn(): int => 42;\n' >"$work/routeproj/src/main.l"
status 0 sh -c 'cd "$1" && exec "$2" pkg install' sh "$work/routeproj" "$compiler"
test -f "$work/routeproj/.lpkg/manifest.json" && test -f "$work/routeproj/lpkg.lock"
status 65 sh -c 'cd "$1" && exec "$2" pkg add json --registry http://127.0.0.1:9' sh "$work/routeproj" "$compiler"
grep -Fq 'name = "json"' "$work/routeproj/lpkg.l"
route_expect() {
    if [ -e "$(dirname "$compiler")/lpkg" ]; then want=65; else want=74; fi
    status "$want" sh -c 'cd "$1" && compiler=$2 && shift 2 && exec "$compiler" pkg "$@"' sh "$work/routeproj" "$compiler" $1
}
if [ -e "$(dirname "$compiler")/lpkg" ]; then want_root=65; else want_root=74; fi
status "$want_root" sh -c 'cd "$1" && exec "$2" pkg add ../lib' sh "$root" "$compiler"
# --range (no name): arg[0]=='-' and not --git, so native routing is false
# and the Node sibling handles it (64 unknown-option; 74 if sibling absent).
if [ -e "$(dirname "$compiler")/lpkg" ]; then want=64; else want=74; fi
status "$want" sh -c 'cd "$1" && exec "$2" pkg add --range ^1.0.0' sh "$root" "$compiler"
route_expect 'add ../lib'
status 65 sh -c 'cd "$1" && exec "$2" pkg add --git https://example.com/x.git --rev 0000000000000000000000000000000000000000' sh "$work/routeproj" "$compiler"
route_expect 'add a/b'
mkdir -p "$root/build/coverage-installed/bin" "$root/build/coverage-installed/libexec/lpkg" "$root/src"
cp "$compiler" "$root/build/coverage-installed/bin/l"
native_lbc="$(dirname "$compiler")/lpkg-native.lbc"
[ -f "$native_lbc" ] || native_lbc="$root/build/lpkg-native.lbc"
cp "$native_lbc" "$root/build/coverage-installed/libexec/lpkg/lpkg-native.lbc"
printf '{\n  version = 1;\n  name = "hello";\n  prefix = "hello";\n  source = "src";\n  dependencies = [];\n}\n' >"$root/lpkg.l"
printf 'module hello.main;\npub let main = fn(): int => 42;\n' >"$root/src/main.l"
status 0 "$root/build/coverage-installed/bin/l" pkg install
test -f "$root/.lpkg/manifest.json"
rm -rf "$root/build/coverage-installed" "$root/.lpkg" "$root/lpkg.l" "$root/lpkg.lock" "$root/src"

# CLI std.strings str_slice / std.fs fs_read_at (`l run` only): distinct
# return codes per failing check, 42 iff all pass.
cat >"$work/slicetest.l" <<'EOF'
module slicetest;
import std.strings as strings;
import std.fs as fs;
int main(){
    if(strings::str_slice("hello",1,3)!="ell")return 1;
    if(strings::str_slice("hello",0,5)!="hello")return 2;
    if(strings::str_slice("hello",5,0)!="")return 3;
    if(strings::str_slice("hello",-1,2)!="")return 4;
    if(strings::str_slice("hello",0,-1)!="")return 5;
    if(strings::str_slice("hello",4,2)!="")return 6;
    if(strings::str_slice("hello",99,0)!="")return 7;
    string r=fs::fs_read_at("examples/answer.l",0,4);
    if(r.length!=4)return 8;
    if(strings::str_slice(r,0,2).length!=2)return 9;
    if(fs::fs_read_at("examples/answer.l",4,4).length!=4)return 10;
    if(fs::fs_read_at("build/cli-slicetest-missing.txt",0,10)!="")return 11;
    if(fs::fs_read_at("examples/answer.l",-1,4)!="")return 12;
    if(fs::fs_read_at("examples/answer.l",0,-1)!="")return 13;
    string big=fs::fs_read_at("examples/answer.l",0,70000);
    string capped=fs::fs_read_at("examples/answer.l",0,65535);
    if(big.length!=capped.length)return 14;
    if(strings::str_slice(big,0,2)!=strings::str_slice(capped,0,2))return 15;
    if(fs::fs_read_at("a\0b",0,4)!="")return 16;
    return 42;
}
EOF
status 42 "$compiler" run "$work/slicetest.l" --manifest "$work/fs-package.json"

# CLI std.env env_getenv (`l run` only): set var, missing var, and the
# cli_path cap arm (256-byte name buffer; 300-char literal exceeds it).
{
    printf 'module envget;\nimport std.env as env;\nint main(){\n'
    printf '%s\n' \
        'if(env::env_getenv("L_TEST_VAR")!="hello")return 1;' \
        'if(env::env_getenv("L_TEST_MISSING_XYZ")!="")return 2;'
    printf 'if(env::env_getenv("'
    head -c 300 /dev/zero | tr '\0' 'x'
    printf '")!="")return 3;\n'
    printf 'return 42;\n}\n'
} >"$work/envget.l"
status 42 sh -c 'L_TEST_VAR=hello exec "$1" run "$2" --manifest "$3"' sh "$compiler" "$work/envget.l" "$work/fs-package.json"

# CLI std.hash hash_file (`l run` only): program prints the digest (or ""
# on any failure) plus a newline and always returns 42 when executed.
cat >"$work/hashfile.l" <<'EOF'
module hashfile;
import std.hash as hash;
import std.io as io;
import std.env as env;
int main(){
    io::write_string(hash::hash_file(env::env_arg(1)));
    io::write_string("\n");
    return 42;
}
EOF
status 42 "$compiler" run "$work/hashfile.l" --manifest "$work/fs-package.json" -- examples/answer.l
printf '%s\n' "$(sha256sum "$root/examples/answer.l" | cut -d' ' -f1)" >"$work/hashfile.expected"
cmp "$work/hashfile.expected" "$work/stdout"
printf '\n' >"$work/hashfile.expected"
status 42 "$compiler" run "$work/hashfile.l" --manifest "$work/fs-package.json" -- build/cli-hashfile-missing
cmp "$work/hashfile.expected" "$work/stdout"
status 42 "$compiler" run "$work/hashfile.l" --manifest "$work/fs-package.json" -- build
cmp "$work/hashfile.expected" "$work/stdout"
long_path=$(head -c 2000 /dev/zero | tr '\0' 'x')
status 42 "$compiler" run "$work/hashfile.l" --manifest "$work/fs-package.json" -- "$long_path"
cmp "$work/hashfile.expected" "$work/stdout"

# CLI std.http http_get_file error codes (`l run` only, no server):
# 50 + result, where -1 transport, -2 malformed URL, -4 TLS unavailable.
cat >"$work/http.l" <<'EOF'
module http;
import std.http as http;
import std.env as env;
int main(){return 50 + http::http_get_file(env::env_arg(1), env::env_arg(2));}
EOF
status 49 "$compiler" run "$work/http.l" --manifest "$work/fs-package.json" -- "http://127.0.0.1:1/x" "$work/http.out"
status 48 "$compiler" run "$work/http.l" --manifest "$work/fs-package.json" -- "ftp://x/y" "$work/http.out"
status 48 "$compiler" run "$work/http.l" --manifest "$work/fs-package.json" -- "http:///x" "$work/http.out"
status 46 sh -c 'L_TLS_LIB=/nonexistent exec "$1" run "$2" --manifest "$3" -- "$4" "$5"' sh "$compiler" "$work/http.l" "$work/fs-package.json" "https://127.0.0.1:1/x" "$work/http.out"
long_url="http://127.0.0.1/x$(head -c 5000 /dev/zero | tr '\0' 'x')"
status 48 "$compiler" run "$work/http.l" --manifest "$work/fs-package.json" -- "$long_url" "$work/http.out"

tail_args=
i=1
while [ "$i" -le 65 ]; do
    tail_args="$tail_args a$i"
    i=$((i+1))
done
# Intentional word splitting of $tail_args into 65 positional args.
status 64 "$compiler" run "$work/env.l" --manifest "$work/fs-package.json" -- $tail_args

# Without `--`: env_argc()==1, so env.l fails its argc!=3 check (code 1).
status 1 "$compiler" run "$work/env.l" --manifest "$work/fs-package.json"

# `l eval` executes the sibling lnix.lbc: 0 valid / 65 invalid / 74 missing.
printf 'module eval;\nint main(){return 42;}\n' >"$work/eval.l"
status 65 "$compiler" eval "$work/eval.l"
grep -Fq "(mode 'l')" "$work/stderr"
status 74 "$compiler" eval "$work/missing.lnix"
if [ -f "$(dirname "$compiler")/lnix.lbc" ] || [ -f "$(dirname "$compiler")/../libexec/lpkg/lnix.lbc" ]; then
    printf '{ name = "demo"; n = -42; on = true; }\n' >"$work/eval.lnix"
    status 0 "$compiler" eval "$work/eval.lnix"
    printf '{"name":"demo","n":-42,"on":true}\n' >"$work/eval.expected"
    cmp "$work/eval.expected" "$work/stdout"
    printf '{ bad = ; }\n' >"$work/eval-bad.lnix"
    status 65 "$compiler" eval "$work/eval-bad.lnix"
    grep -Fq 'lpkg:' "$work/stderr"
    : >"$work/eval-empty.lnix"
    status 65 "$compiler" eval "$work/eval-empty.lnix"
else
    echo "note: lnix.lbc missing beside compiler; skipping lnix eval cases" >&2
fi

# The same declared source bytes at different absolute paths must produce identical artifacts.
mkdir "$work/relocated"
cp "$root/examples/answer.l" "$work/relocated/answer.l"
printf '{"version":1,"package":"test","module_roots":[{"package":"test","prefix":"examples","path":"."}],"dependencies":[]}' >"$work/relocated/package.json"
status 0 source_compiler compile "$root/examples/answer.l" -o "$work/original.lbc"
status 0 "$compiler" compile "$work/relocated/answer.l" --manifest "$work/relocated/package.json" -o "$work/relocated.lbc"
cmp "$work/original.lbc" "$work/relocated.lbc"
echo "integration: $count checks passed"
