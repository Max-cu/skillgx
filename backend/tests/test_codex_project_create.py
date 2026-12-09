import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import codex_project_directory
from app.codex_cas import CasAccounts
from app.codex_metadata import MetadataStore
from app.codex_project_chat import ProjectChat
from app.codex_projects import Projects, build_router


class ProjectCreationTest(unittest.TestCase):
    def test_initial_members_are_added_with_project_and_invalid_members_roll_back(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = MetadataStore(root / 'projects.db')
            accounts = CasAccounts(store)
            accounts.initialize()
            accounts.bind({'owner': 'owner-id', 'existing': 'existing-id'})
            projects = Projects(store, root / 'files')
            projects.initialize_local()
            ProjectChat(projects, root / 'chat').initialize_local()
            app = FastAPI()
            app.state.projects = projects
            app.state.cas = True

            def current_user(request: Request):
                return request.headers.get('x-user', 'owner-id')

            app.include_router(build_router(current_user))
            directory = {'username': 'colleague', 'name': '张工', 'department': '工艺部'}
            route = '/api/v1/codex/projects'
            with TestClient(app) as client:
                with patch.object(codex_project_directory, 'configured_origin', return_value=None):
                    response = client.post(route, json={'name': '项目', 'members': [
                        {'username': 'existing'}, {'username': 'missing'}]})
                    self.assertEqual(response.status_code, 404)
                    self.assertEqual(client.get(route).json(), [])
                with patch.object(codex_project_directory, 'configured_origin', return_value='directory'), \
                        patch.object(codex_project_directory, 'search', return_value=[directory]), \
                        patch.object(codex_project_directory, 'lookup', return_value=directory) as lookup:
                    options = client.get(route + '/directory?q=张&offset=0').json()['items']
                    self.assertEqual(options, [{**directory, 'id': None, 'inProject': False}])
                    response = client.post(route, json={'name': '项目', 'members': [
                        {'username': 'colleague'}, {'username': ' COLLEAGUE '}]})
                    self.assertEqual(response.status_code, 201)
                    lookup.assert_called_once_with('directory', 'colleague')
                project = response.json()
                self.assertEqual(project['description'], '')
                self.assertEqual([member['name'] for member in project['members']], ['项目负责人', '张工'])
                member, = [member for member in project['members'] if member['role'] == 'member']
                self.assertEqual(client.get(route + '/' + project['id'], headers={'x-user': member['id']}).status_code, 200)
                self.assertEqual(client.get(route + '/' + project['id'], headers={'x-user': 'outsider'}).status_code, 404)

