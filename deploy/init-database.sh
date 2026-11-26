#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
root="${1:?Specify the installation directory}"
kind="${2:?Specify prod or qa}"
case "$kind" in prod) dbname=team_hub; role=hub_app;; qa) dbname=hub_qa; role=hub_qa_app;; *) exit 2;; esac
node="$root/deploy/node"
pgbase="$root/deploy/ubuntu-pg/root"
export LD_LIBRARY_PATH="$pgbase/usr/lib/x86_64-linux-gnu"
pg="$pgbase/usr/lib/postgresql/16/bin"
socket="$root/state/pg-socket"
private="$root/state/$kind"
mkdir -p -m 700 "$private" "$private/objects"
test ! -e "$private/runtime.env"
export HUB_INSTALL_DIR="$root" HUB_INSTALL_PRIVATE="$private" HUB_INSTALL_ROLE="$role" HUB_INSTALL_DB="$dbname" HUB_INSTALL_KIND="$kind"
python3 - <<'PY'
import os, pathlib, secrets, urllib.parse
private=pathlib.Path(os.environ["HUB_INSTALL_PRIVATE"])
root=pathlib.Path(os.environ["HUB_INSTALL_DIR"])
role=os.environ["HUB_INSTALL_ROLE"]
database=os.environ["HUB_INSTALL_DB"]
prod=os.environ["HUB_INSTALL_KIND"]=="prod"
password=secrets.token_hex(32)
bootstrap=secrets.token_urlsafe(24)
token_path=root/"state"/"hindsight-service-token"
values={
"DATABASE_URL":f"postgresql://{role}:{password}@127.0.0.1:15438/{database}",
"HUB_PORT":"18888" if prod else "18889",
"HUB_BIND":"0.0.0.0" if prod else "127.0.0.1",
"HUB_LAN_HOST":"172.16.111.100" if prod else "127.0.0.1",
"HUB_WEB_LAN_HTTP":"1" if prod else "0",
"HUB_LOCAL_MCP_HTTP":"1",
"HUB_OBJECT_DIR":str(private/"objects"),
"HUB_UPLOAD_SECRET":secrets.token_hex(32),
"HUB_PROXY_SECRET":secrets.token_hex(32),
"HUB_RESOURCE_CREDENTIAL_KEY":secrets.token_hex(32),
"HUB_HINDSIGHT_URL":"http://127.0.0.1:8889" if prod else "http://127.0.0.1:18910",
"HUB_WEB_URL":"http://172.16.111.100:18888" if prod else "http://127.0.0.1:18889",
"HUB_TIMEZONE":"Asia/Shanghai",
}
if prod and token_path.is_file(): values["HUB_HINDSIGHT_TOKEN_FILE"]=str(token_path)
(private/"runtime.env.new").write_text("".join(f"{key}={value}\n" for key,value in values.items()))
(private/"bootstrap-password").write_text(bootstrap+"\n")
(private/"db-init.sql").write_text(f"CREATE ROLE {role} LOGIN PASSWORD '{password}';\nCREATE DATABASE {database} OWNER hub_root;\nREVOKE CONNECT ON DATABASE {database} FROM PUBLIC;\nGRANT CONNECT ON DATABASE {database} TO {role};\n")
(private/"migrate.env").write_text("DATABASE_URL=postgresql://hub_root@localhost:15438/"+database+"?host="+urllib.parse.quote(str(root/"state"/"pg-socket"),safe="")+"\n")
PY
"$pg/psql" -X -h "$socket" -p 15438 -U hub_root -d postgres -v ON_ERROR_STOP=1 -f "$private/db-init.sql"
rm "$private/db-init.sql"
"$node" --env-file="$private/migrate.env" packages/database/migrate.js
"$pg/psql" -X -h "$socket" -p 15438 -U hub_root -d "$dbname" -v ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO $role;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO $role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO $role;
REVOKE ALL ON TABLE schema_migrations FROM $role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO $role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO $role;
SQL
"$node" --env-file="$private/runtime.env.new" packages/auth/bootstrap.js admin 部门管理员 "$private/bootstrap-password"
mv "$private/runtime.env.new" "$private/runtime.env"
