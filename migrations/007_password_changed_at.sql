-- Sign-ins issued before a password change stop working.
alter table person add column password_changed_at timestamptz;
