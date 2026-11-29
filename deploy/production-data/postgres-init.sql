CREATE ROLE portal LOGIN;
REVOKE CONNECT ON DATABASE portal FROM PUBLIC;
GRANT CONNECT ON DATABASE portal TO portal;
CREATE SCHEMA portal AUTHORIZATION portal;
ALTER ROLE portal IN DATABASE portal SET search_path = portal;
-- The official image requires a bootstrap password, but local administration
-- uses peer authentication and the admin role must not have a usable password.
ALTER ROLE postgres PASSWORD NULL;
